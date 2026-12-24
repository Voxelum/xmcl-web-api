import { collectLatest, type OriginState } from "./latestOrigin.ts";
import { hardAge, type LatestEnv, latestKey } from "./latestSnapshot.ts";
import type { DurableObjectState } from "./cloudflare/types.ts";

export function enabled(env: LatestEnv) {
  return env.LATEST_MODE === "warm" || env.LATEST_MODE === "serve";
}
export async function enqueueLatest(env: LatestEnv, delivery = "cron") {
  if (!enabled(env) || !env.LATEST_SYNC || !env.LATEST_KV) {
    return new Response(null, { status: 503 });
  }
  const ns = env.LATEST_SYNC;
  return await ns.get(ns.idFromName(latestKey(env))).fetch(
    new Request("https://latest.internal/", { method: "POST", body: delivery }),
  );
}
export async function latestCron(env: LatestEnv) {
  if (!enabled(env)) return;
  try {
    if ((await enqueueLatest(env)).ok) return;
  } catch { /* independent of the other scheduled tasks */ }
  console.warn({ event: "latest.enqueue_failed" });
}

type Storage = DurableObjectState["storage"];
type Meta = { slot: number; count: number; verifiedAt: number };
// Two banks: only switch the manifest after every chunk and KV publication succeeds.
async function previous(db: Storage, meta?: Meta) {
  if (!meta || Date.now() - meta.verifiedAt >= hardAge) return;
  const decoder = new TextDecoder();
  let raw = "";
  for (let i = 0; i < meta.count; i++) {
    const part = await db.get<Uint8Array>(`p:${meta.slot}:${i}`);
    if (!part) return;
    raw += decoder.decode(part, { stream: true });
  }
  return JSON.parse(raw + decoder.decode()) as OriginState;
}
const chunk = 96000;
export class LatestSyncObject {
  private running = false;
  // Serialize only short admissions; never hold this queue across origin I/O.
  private admission = Promise.resolve();
  constructor(
    private readonly state: {
      storage: Storage & { getAlarm(): Promise<number | null> };
    },
    private readonly env: LatestEnv,
  ) {}
  async fetch(request: Request) {
    const id = await request.text();
    if (
      request.method !== "POST" || (id !== "cron" && !/^[0-9a-f]{64}$/.test(id))
    ) return new Response(null, { status: 400 });
    const result = this.admission.then(() => this.admit(id));
    this.admission = result.then(() => {}, () => {});
    return result;
  }
  private async admit(id: string) {
    const db = this.state.storage;
    const now = Date.now();
    const recent = (await db.get<Array<[string, number]>>("seen") ?? []).filter(
      ([, at]) => now - at < hardAge,
    );
    if (id !== "cron" && recent.some(([value]) => value === id)) {
      return new Response(null, { status: 204 });
    }
    const after = await db.get<number>("after") ?? 0;
    // Only the first trigger schedules an alarm; bursts cannot postpone it.
    if (await db.getAlarm() === null) {
      await db.setAlarm(Math.max(now + 1000, after));
    }
    if (id !== "cron") {
      recent.push([id, now]);
      await db.put("seen", recent.slice(-512));
    }
    return new Response(null, { status: 202 });
  }
  async alarm() {
    if (this.running) {
      await this.state.storage.setAlarm(Date.now() + 30000);
      return;
    }
    this.running = true;
    const db = this.state.storage;
    try {
      if (!enabled(this.env) || !this.env.LATEST_KV) return;
      const key = latestKey(this.env);
      const start = Date.now();
      const after = await db.get<number>("after") ?? 0;
      if (after > start) {
        await db.setAlarm(after);
        return;
      }
      await db.put("after", start + 30000);
      const meta = await db.get<Meta>("meta");
      if (meta && meta.verifiedAt >= start) return;
      const old = await previous(db, meta);
      const { state, requests, notModified, ...data } = await collectLatest(
        old,
        this.env.LATEST_GITHUB_TOKEN,
      );
      const value = JSON.stringify({ ...data, key, verifiedAt: start });
      const enc = new TextEncoder();
      if (enc.encode(value).length > 8388608 || Date.now() - start > 180000) {
        throw new Error("Snapshot budget");
      }
      const bytes = enc.encode(JSON.stringify(state));
      const slot = meta?.slot === 1 ? 0 : 1;
      const count = Math.ceil(bytes.length / chunk);
      for (let i = 0; i < count; i++) {
        await db.put(`p:${slot}:${i}`, bytes.slice(i * chunk, (i + 1) * chunk));
      }
      // Single DO per environment, no parallel publishers or writes from serving paths.
      await this.env.LATEST_KV.put(key, value, {
        expiration: Math.floor((start + hardAge) / 1000),
      });
      await db.put("meta", { slot, count, verifiedAt: start });
      await db.put("failures", 0);
      console.log({
        event: "latest.published",
        requests,
        notModified,
        complete: data.complete,
        count: data.releases.length,
        elapsedMs: Date.now() - start,
      });
    } catch (error) {
      const n = Math.min(6, (await db.get<number>("failures") ?? 0) + 1);
      const retry =
        Number((error as { retryAfterMs?: number })?.retryAfterMs) || 0;
      const after = Date.now() + Math.max(30000 * 2 ** (n - 1), retry);
      await db.put("failures", n);
      await db.put("after", after);
      await db.setAlarm(after);
      console.warn({
        event: "latest.refresh_failed",
        throttled: retry > 0,
        failures: n,
      });
    } finally {
      this.running = false;
    }
  }
}
