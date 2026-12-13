import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AppEnv } from "../types.ts";
import { MemoryBillingStore } from "../ledger.ts";
import { TurnCredentialMeter } from "../turnMetering.ts";
import { createRtcRoutes } from "./rtc.ts";

async function fixture(fetcher: typeof fetch, key = btoa("k".repeat(32))) {
  const store = new MemoryBillingStore();
  const now = new Date();
  await store.transaction((s) => s.plusSubscriptions.set("plus", {
    subscriptionId: "plus", accountId: "account", status: "active",
    currentPeriodStartedAt: new Date(now.getTime() - 1000).toISOString(),
    currentPeriodEndsAt: new Date(now.getTime() + 100_000_000).toISOString(),
  }));
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("xmclPrincipal", { accountId: "account", sessionId: "test", familyId: "test",
      scopes: ["account:read"], issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 100_000).toISOString() });
    await next();
  });
  app.route("/", createRtcRoutes({
    fetch: fetcher, resolveTurnEntitlement: async () => true,
    resolveTurnMeter: async () => new TurnCredentialMeter(store),
    resolveConfig: () => ({ CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_APP_ID: "fake",
      CLOUDFLARE_ACCOUNT_ID: "fake", CLOUDFLARE_ANALYTICS_API_TOKEN: "fake", XMCL_TURN_CREDENTIAL_KEY: key }),
  }));
  return { store, request: () => app.request("https://test/v1/rtc/official", { method: "POST" }) };
}
const server = { urls: ["stun:example.test", "turn:example.test:3478?transport=udp", "https://bad", "turn:user@evil"], username: "fake", credential: "fake" };
Deno.test("RTC serves first/repeat credentials and original session, array and object provider shapes", async () => {
  for (const shape of [[server], server]) {
    let calls = 0;
    const { request } = await fixture(async () => { calls++; return Response.json({ iceServers: shape }); });
    const first = await request();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    const body = await first.json();
    assert.equal(body.servers.length, 1);
    assert.deepEqual(body.servers[0].urls, ["turn:example.test:3478?transport=udp"]);
    assert.ok(body.ttl > 0 && body.ttl <= 86400);
    assert.ok(Date.parse(body.expiresAt) >= Date.now() + body.ttl * 1000 - 1000);
    const repeat = await (await request()).json();
    assert.deepEqual(repeat.servers, body.servers);
    assert.equal(repeat.turnSessionId, body.turnSessionId);
    assert.equal(repeat.expiresAt, body.expiresAt);
    assert.ok(repeat.ttl <= body.ttl);
    assert.equal(calls, 1);
  }
});
Deno.test("RTC provider errors and unknown outcomes never release or reissue", async () => {
  for (const response of [
    () => new Response("error", { status: 500 }),
    () => new Response("not json"),
    () => Response.json({ iceServers: { urls: ["turn:example.test"] } }),
    () => Response.json({ iceServers: [] }),
    () => { throw new Error("network lost"); },
  ]) {
    let calls = 0;
    const { request, store } = await fixture(async () => { calls++; return response(); });
    assert.equal((await request()).status, 503);
    assert.equal((await request()).status, 503);
    assert.equal(calls, 1);
    assert.equal(await store.read((s) => s.turnCredentialIssuances.size), 1);
  }
});
Deno.test("RTC invalid key fails before provider IO or reservation", async () => {
  let calls = 0;
  const { request, store } = await fixture(async () => { calls++; return Response.json({ iceServers: [server] }); }, "invalid");
  assert.equal((await request()).status, 503);
  assert.equal(calls, 0);
  assert.equal(await store.read((s) => s.turnCredentialIssuances.size), 0);
});

Deno.test("RTC concurrent requests reserve once and can retry after completion", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => entered = resolve);
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => finish = resolve);
  let calls = 0;
  const { request } = await fixture(async () => {
    calls++; entered(); await blocked;
    return Response.json({ iceServers: [server] });
  });
  const first = request();
  await started;
  assert.equal((await request()).status, 503);
  finish();
  assert.equal((await first).status, 200);
  assert.equal((await request()).status, 200);
  assert.equal(calls, 1);
});
