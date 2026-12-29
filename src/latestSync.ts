import {
  collectLatest,
  LatestDenied,
  type OriginState,
} from "./latestOrigin.ts";
import {
  digestLatest,
  hardAge,
  type LatestEnv,
  latestKey,
} from "./latestSnapshot.ts";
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
type Meta = {
  chunks: { slot: number; hash: string }[];
  verifiedAt: number;
  digest: string;
  storedAt: number;
};
// Two banks: only switch the manifest after every chunk and KV publication succeeds.
async function previous(db: Storage, meta?: Meta) {
  if (!meta || Date.now() - meta.verifiedAt >= hardAge) return;
  const decoder = new TextDecoder();
  let raw = "";
  for (const [i, ref] of meta.chunks.entries()) {
    const part = await db.get<Uint8Array<ArrayBuffer>>(`p:${ref.slot}:${i}`);
    if (!part || await digestLatest(part) !== ref.hash) return;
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
    const start = Date.now();
    const metrics = {
      stage: "do_read",
      httpStatus: undefined as number | undefined,
      originCalls: 0,
      chunkWrites: 0,
      publicBytes: 0,
      stateBytes: 0,
    };
    const observe = (stage: string, status?: number) => {
      metrics.stage = stage;
      metrics.httpStatus = status;
      if (stage.endsWith("_fetch")) metrics.originCalls++;
    };
    const db = this.state.storage;
    try {
      if (!enabled(this.env) || !this.env.LATEST_KV) return;
      const key = latestKey(this.env);
      const after = await db.get<number>("after") ?? 0;
      if (after > start) {
        await db.setAlarm(after);
        return;
      }
      await db.put("after", start + 30000);
      if (!this.env.LATEST_GITHUB_TOKEN?.trim()) {
        console.warn({ event: "latest.missing_token" });
        return;
      }
      const meta = await db.get<Meta>("manifest-v3");
      if (meta && meta.verifiedAt >= start) return;
      const old = await previous(db, meta);
      const { state, requests, notModified, ...data } = await collectLatest(
        old,
        this.env.LATEST_GITHUB_TOKEN,
        observe,
      );
      observe("budget");
      const value = JSON.stringify(data);
      const digest = await digestLatest(value);
      const enc = new TextEncoder();
      metrics.publicBytes = enc.encode(value).length;
      if (metrics.publicBytes > 8388608 || Date.now() - start > 180000) {
        throw new Error("Snapshot budget");
      }
      const bytes = enc.encode(JSON.stringify(state));
      const chunks: Meta["chunks"] = [];
      metrics.stateBytes = bytes.length;
      observe("do_chunks");
      for (let i = 0; i * chunk < bytes.length; i++) {
        const part = bytes.slice(i * chunk, (i + 1) * chunk);
        const hash = await digestLatest(part);
        const ref = meta?.chunks[i];
        if (old && ref?.hash === hash) {
          chunks.push(ref);
          continue;
        }
        const slot = ref?.slot === 1 ? 0 : 1;
        await db.put(`p:${slot}:${i}`, part);
        chunks.push({ slot, hash });
        metrics.chunkWrites++;
      }
      // Blobs outlive the last permitted pointer by at least one day. Never
      // publish an older fallback when a new pointer arrives before its blob.
      observe("kv_read");
      const publishBlob = !old || meta?.digest !== digest ||
        start - meta.storedAt >= 5 * hardAge ||
        // One read per unchanged cycle prevents a lost blob from leaving a
        // continuously revalidated pointer dangling for days.
        await this.env.LATEST_KV.get(`${key}:${digest}`) !== value;
      const storedAt = publishBlob ? start : meta!.storedAt;
      if (publishBlob) {
        observe("kv_content");
        await this.env.LATEST_KV.put(`${key}:${digest}`, value, {
          expiration: Math.floor((start + 7 * hardAge) / 1000),
        });
      }
      observe("kv_pointer");
      await this.env.LATEST_KV.put(
        key,
        JSON.stringify({ key, digest, verifiedAt: start }),
        {
          expiration: Math.floor((start + hardAge) / 1000),
        },
      );
      observe("do_commit");
      await db.put("manifest-v3", {
        chunks,
        digest,
        storedAt,
        verifiedAt: start,
      });
      await db.put("failures", 0);
      console.log({
        event: "latest.published",
        chunkWrites: metrics.chunkWrites,
        publishBlob,
        publicBytes: metrics.publicBytes,
        stateBytes: bytes.length,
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
        ...metrics,
        elapsedMs: Date.now() - start,
        reason: error instanceof Error &&
            [
              "TypeError",
              "SyntaxError",
              "TimeoutError",
              "AbortError",
              "RangeError",
            ].includes(error.name)
          ? error.name
          : "other",
        backoffApplied: retry > 0,
        throttled: metrics.httpStatus === 429 ||
          (error instanceof LatestDenied &&
            (error.denial === "primary" || error.denial === "secondary")),
        ...(error instanceof LatestDenied
          ? {
            denial: error.denial,
            detail: error.detail,
            shape: error.shape,
            quotaState: error.quotaState,
            apiVersionMarker: error.apiVersionMarker,
            githubMarker: error.githubMarker,
            quotaEmpty: error.quotaEmpty,
            retryHeader: error.retryHeader,
          }
          : {}),
        failures: n,
      });
    } finally {
      this.running = false;
    }
  }
}
