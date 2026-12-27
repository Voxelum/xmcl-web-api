import assert from "node:assert/strict";
import { latestCron, LatestSyncObject } from "./latestSync.ts";
import {
  digestLatest,
  hardAge,
  type LatestEnv,
  latestKey,
  readLatest,
} from "./latestSnapshot.ts";
import latest from "./routes/latest.ts";
import installer from "./routes/appinstaller.ts";
function fixture() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    async get<T>(k: string) {
      return map.get(k) as T | undefined;
    },
    async put<T>(k: string, v: T) {
      map.set(k, v);
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at: number) {
      alarm = at;
    },
    async deleteAlarm() {
      alarm = null;
    },
    async deleteAll() {
      map.clear();
    },
  };
  const kv = new Map<string, string>();
  const env: LatestEnv = {
    XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
    LATEST_MODE: "serve",
    LATEST_KV: {
      async get(k) {
        return kv.get(k) ?? null;
      },
      async put(k, v) {
        kv.set(k, v);
      },
    },
  };
  const object = new LatestSyncObject({ storage }, env);
  const submit = (id: string) =>
    object.fetch(new Request("https://test/", { method: "POST", body: id }));
  return { env, object, storage, kv, submit, map };
}
Deno.test("alarm dedupe, single writer, persisted conditional validation, throttle and withdrawal", async () => {
  const { env, storage, object, submit, kv, map } = fixture();
  const orig = fetch;
  const now = Date.now;
  let time = now();
  let requests = 0;
  const cacheDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  try {
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: undefined,
    });
    Date.now = () => time;
    const burst = await Promise.all(
      Array.from({ length: 10 }, () => submit("a".repeat(64))),
    );
    assert.equal(burst.filter((r) => r.status === 202).length, 1);
    assert.equal((await submit("a".repeat(64))).status, 204);
    const alarm = await storage.getAlarm();
    time += 1000;
    await submit("cron");
    assert.equal(await storage.getAlarm(), alarm);
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/x-minecraft-launcher")) {
        return Response.json({
          id: 1,
          full_name: "Voxelum/x-minecraft-launcher",
          private: false,
          visibility: "public",
        });
      }
      if (String(url).includes("raw.githubusercontent")) {
        return new Response(null, { status: 404 });
      }
      requests++;
      if (requests === 2) {
        assert.equal(new Headers(init?.headers).get("if-none-match"), '"v1"');
        return new Response(null, { status: 304 });
      }
      if (requests === 3) {
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "600" },
        });
      }
      if (requests === 4) return Response.json([]);
      return Response.json([{
        tag_name: "v1.0.0",
        prerelease: false,
        draft: false,
        body: "文".repeat(50000),
        assets: [],
      }], { headers: { etag: '"v1"' } });
    };
    await object.alarm();
    assert.equal(requests, 0);
    env.LATEST_GITHUB_TOKEN = "fixture";
    time += 30000;
    await Promise.all([object.alarm(), object.alarm()]);
    assert.equal(requests, 1);
    const first = await readLatest(env);
    assert.equal(first?.releases[0].body.length, 50000);
    time += 300000;
    await new LatestSyncObject({ storage }, env).alarm();
    assert.equal((await readLatest(env))?.verifiedAt, time);
    const saved = kv.get(latestKey(env));
    assert.equal(kv.size, 2);
    assert.ok(saved && saved.length < 256);
    assert.ok(![...map.keys()].includes("p:0:0"));
    const contentKey = latestKey(env) + ":" + JSON.parse(saved).digest;
    const value = kv.get(contentKey)!;
    kv.delete(contentKey);
    await assert.rejects(() => readLatest(env));
    kv.set(contentKey, value + " ");
    await assert.rejects(() => readLatest(env));
    time += 300000;
    requests = 1; // Repeat a valid 304 with corrupted KV content.
    await object.alarm();
    assert.equal(kv.get(contentKey), value);
    const repaired = kv.get(latestKey(env));
    time += 300000;
    await object.alarm();
    assert.equal(map.get("after"), time + 600000);
    await object.alarm();
    assert.equal(requests, 3);
    assert.equal(kv.get(latestKey(env)), repaired);
    time += 600000;
    await object.alarm();
    assert.deepEqual((await readLatest(env))?.releases, []);
    kv.set(latestKey(env), saved!);
    await assert.rejects(() => readLatest(env), /Older latest generation/);
  } finally {
    if (cacheDescriptor) {
      Object.defineProperty(globalThis, "caches", cacheDescriptor);
    } else Reflect.deleteProperty(globalThis, "caches");
    globalThis.fetch = orig;
    Date.now = now;
  }
});
Deno.test("cold serve fails closed, optional edge, isolated stage, absolute TTL, zero request origin", async () => {
  const { env, kv } = fixture();
  const now = Date.now;
  let time = now();
  const orig = fetch;
  let calls = 0;
  const cache = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  try {
    Date.now = () => time;
    globalThis.fetch = async () => {
      calls++;
      throw new Error("no origin");
    };
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        open: async () => ({
          match: async (k: string) =>
            cache.has(k) ? new Response(cache.get(k)) : undefined,
          put: async (k: string, r: Response) => {
            cache.set(k, await r.text());
          },
        }),
      },
    });
    assert.equal(await readLatest({}), undefined);
    assert.equal(await readLatest({ ...env, LATEST_MODE: "warm" }), undefined);
    await latestCron(env);
    assert.equal((await latest.request("/latest", {}, env)).status, 503);
    const key = latestKey(env);
    const raw = JSON.stringify({
      key,
      verifiedAt: time,
      complete: true,
      notes: {},
      releases: [{
        tag_name: "v1.0.0",
        draft: false,
        body: "ok",
        prerelease: false,
        assets: [{
          name: "xmcl-1.0.0-win32-x64.appx",
          browser_download_url:
            "https://github.com/voxelum/x-minecraft-launcher/releases/download/v1.0.0/xmcl-1.0.0-win32-x64.appx",
        }],
      }],
    });
    const digest = await digestLatest(raw);
    kv.set(`${key}:${digest}`, raw);
    kv.set(key, JSON.stringify({ key, verifiedAt: time, digest }));
    assert.equal(
      (await latest.request("/latest?version=0.5.0", {
        headers: { "Accept-Language": "zh" },
      }, env)).status,
      200,
    );
    kv.clear();
    assert.equal(
      (await installer.request("/appinstaller", {}, env)).status,
      200,
    );
    const prod = { ...env, XMCL_DEPLOYMENT_ENVIRONMENT: "production" };
    kv.set(latestKey(prod), raw);
    await assert.rejects(() => readLatest(prod));
    time += hardAge;
    await assert.rejects(() => readLatest(env));
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = orig;
    Date.now = now;
    if (descriptor) Object.defineProperty(globalThis, "caches", descriptor);
    else Reflect.deleteProperty(globalThis, "caches");
  }
});
