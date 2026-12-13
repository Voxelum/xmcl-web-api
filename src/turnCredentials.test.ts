import assert from "node:assert/strict";
import { MemoryBillingStore } from "./ledger.ts";
import { TurnCredentialMeter, runTurnMeteringSweep } from "./turnMetering.ts";
import { credentialKey, decryptCredentials, encryptCredentials, remainingCredentialTtl } from "./turnCredentials.ts";

const start = Date.parse("2026-08-12T00:00:00Z");
const servers = [{ urls: ["turn:example.test:3478"], username: "test", credential: "fake-only" }];
async function fixture() {
  const store = new MemoryBillingStore();
  await store.transaction((s) => s.plusSubscriptions.set("plus", {
    subscriptionId: "plus", accountId: "account", status: "active",
    currentPeriodStartedAt: "2026-08-01T00:00:00Z", currentPeriodEndsAt: "2026-09-01T00:00:00Z",
  }));
  let now = start;
  return { store, meter: new TurnCredentialMeter(store, () => new Date(now)), setNow: (value: number) => now = value };
}
Deno.test("TURN first issuance, encrypted reuse, serialized restart and expiry", async () => {
  const { store, meter, setNow } = await fixture();
  const key = await credentialKey(btoa("k".repeat(32)));
  const first = (await meter.reserve("account", "first", 300, "session"))!;
  assert.equal(first.fresh, true);
  const encrypted = await encryptCredentials(key, first.issuance, servers);
  assert.ok(!JSON.stringify(encrypted).includes("fake-only"));
  await meter.complete("first", encrypted);
  setNow(start + 100_001);
  const repeat = (await meter.reserve("account", "ignored", 300))!;
  assert.equal(repeat.fresh, false);
  assert.equal(remainingCredentialTtl(repeat.issuance, start + 100_001), 199);
  // Round-trip all Map/Set data through JSON, into a separate store and meter.
  const snapshot = await store.read((s) => JSON.stringify(s, (_k, v) =>
    v instanceof Map ? { map: [...v] } : v instanceof Set ? { set: [...v] } : v));
  const restored = JSON.parse(snapshot, (_k, v) => Array.isArray(v?.map) ? new Map(v.map) : Array.isArray(v?.set) ? new Set(v.set) : v);
  const restartedStore = new MemoryBillingStore();
  await restartedStore.transaction((s) => Object.assign(s, restored));
  const restarted = new TurnCredentialMeter(restartedStore, () => new Date(start + 100_001));
  const reused = (await restarted.reserve("account", "new", 300))!;
  assert.equal(reused.issuance.turnSessionId, "session");
  assert.deepEqual(await decryptCredentials(key, reused.issuance), servers);
  for (const field of ["accountId", "customIdentifier", "turnSessionId", "expiresAt"] as const) {
    await assert.rejects(() => decryptCredentials(key, { ...reused.issuance, [field]: "tampered" }));
  }
  const wrongKey = await credentialKey(btoa("x".repeat(32)));
  await assert.rejects(() => decryptCredentials(wrongKey, reused.issuance));
  setNow(start + 300_000);
  assert.equal(remainingCredentialTtl(repeat.issuance, start + 300_000), 0);
  assert.equal((await meter.reserve("account", "after-expiry", 300))?.fresh, true);
});
Deno.test("TURN concurrent reservations never duplicate provider work; pending/legacy remain locked forever", async () => {
  const { store, meter, setNow } = await fixture();
  const results = await Promise.allSettled([
    meter.reserve("account", "one", 300), meter.reserve("account", "two", 300),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  setNow(start + 100_000_000);
  await meter.pruneFinalized(new Date(start + 100_000_000));
  await assert.rejects(() => meter.reserve("account", "three", 300));
  await store.transaction((s) => { const i = s.turnCredentialIssuances.get("one")!; delete i.credentialState; });
  await meter.pruneFinalized(new Date(start + 100_000_000));
  await assert.rejects(() => meter.reserve("account", "four", 300));
});
Deno.test("TURN rechecks quota and subscription for persisted credentials; completion is conditional", async () => {
  const { store, meter } = await fixture();
  const first = (await meter.reserve("account", "one", 300))!;
  const key = await credentialKey(btoa("k".repeat(32)));
  const encrypted = await encryptCredentials(key, first.issuance, servers);
  await meter.complete("one", encrypted);
  await assert.rejects(() => meter.complete("one", encrypted));
  await store.transaction((s) => s.allowanceUsage.set(first.issuance.sourceKey, { aiUnits: 0, turnEgressBytes: 20_000_000_000 }));
  assert.equal(await meter.reserve("account", "two", 300), undefined);
  await store.transaction((s) => { s.allowanceUsage.clear(); s.plusSubscriptions.clear(); });
  assert.equal(await meter.reserve("account", "three", 300), undefined);
  await assert.rejects(() => credentialKey(undefined));
  await assert.rejects(() => credentialKey("invalid"));
});

Deno.test("TURN generation latency cannot extend client TTL or unlock provider credentials early", async () => {
  const { meter, setNow } = await fixture();
  const key = await credentialKey("ab".repeat(32));
  const first = (await meter.reserve("account", "slow", 300))!;
  setNow(start + 10_000);
  await meter.complete("slow", await encryptCredentials(key, first.issuance, servers));
  const ready = (await meter.reserve("account", "unused", 300))!;
  assert.equal(ready.issuance.expiresAt, first.issuance.expiresAt);
  assert.equal(ready.issuance.exclusionExpiresAt, new Date(start + 310_000).toISOString());
  assert.equal(remainingCredentialTtl(ready.issuance, start + 10_000), 290);
  setNow(start + 300_000);
  await assert.rejects(() => meter.reserve("account", "too-early", 300));
  setNow(start + 310_000);
  assert.equal((await meter.reserve("account", "safe", 300))?.fresh, true);
});

Deno.test("TURN analytics query, eligibility and pruning include the provider expiry tail", async () => {
  const { meter, setNow, store } = await fixture();
  const key = await credentialKey("ab".repeat(32));
  const first = (await meter.reserve("account", "slow", 300))!;
  setNow(start + 10_000);
  await meter.complete("slow", await encryptCredentials(key, first.issuance, servers));
  const at = new Date(start + 300_000 + 2 * 60 * 60 * 1000 + 1);
  assert.equal((await meter.dueForAnalytics(at)).length, 1);
  await runTurnMeteringSweep(meter, { accountId: "fake", apiToken: "fake" }, at, async (_input, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.variables.end, new Date(start + 310_000).toISOString());
    return Response.json({ data: { viewer: { accounts: [{ usage: [{ sum: { egressBytes: 123 } }] }] } } });
  });
  assert.equal(await store.read((s) => s.turnCredentialIssuances.get("slow")?.observedEgressBytes), 123);
  await meter.pruneFinalized(new Date(start + 310_000 + 2 * 60 * 60 * 1000));
  assert.equal(await store.read((s) => s.turnCredentialIssuances.size), 0);
});
