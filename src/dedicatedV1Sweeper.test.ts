import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BillingService } from "./billing.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import { runDedicatedV1ScheduledSweep } from "./dedicatedV1Sweeper.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";

function createSweepFixture() {
  let clock = Date.parse("2026-12-10T10:00:00.000Z");
  let seq = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  const service = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });

  const instances = new Map<
    string,
    {
      id: string;
      name: string;
      status: string;
      pendingStatus: string;
      address: string;
      regionCode?: string;
      zoneCode?: string;
    }
  >();
  const releasedIds: string[] = [];
  const listCalls: Array<{ regionCode: string; zoneCode: string }> = [];

  const deps: DedicatedV1RuntimeDeps = {
    now: () => new Date(clock),
    lightnode: {
      submitCreateInstance(input) {
        const id = `ecs-sw-${++seq}`;
        instances.set(id, {
          id,
          name: input.instanceName,
          status: "STARTED",
          pendingStatus: "NONE",
          address: `203.0.113.${seq % 200}`,
        });
        return Promise.resolve({ asyncTaskUUID: `tc-${id}`, instanceId: id });
      },
      getInstance(id) {
        const found = instances.get(id);
        if (!found) return Promise.resolve(undefined);
        return Promise.resolve({
          id: found.id,
          name: found.name,
          regionCode: "cn-taiwan-2",
          zoneCode: "cn-taiwan-2-a",
          cpu: 2,
          memoryGiB: 4,
          systemDiskGiB: 50,
          dataDiskGiB: 100,
          status: found.status,
          pendingStatus: found.pendingStatus,
          address: found.address,
        });
      },
      listInstances(regionCode, zoneCode) {
        listCalls.push({ regionCode, zoneCode });
        return Promise.resolve(
          [...instances.values()]
            .filter((found) => {
              const foundRegion = found.regionCode ?? "cn-taiwan-2";
              const foundZone = found.zoneCode ?? "cn-taiwan-2-a";
              return foundRegion === regionCode && foundZone === zoneCode;
            })
            .map((found) => ({
              id: found.id,
              name: found.name,
              regionCode: found.regionCode ?? "cn-taiwan-2",
              zoneCode: found.zoneCode ?? "cn-taiwan-2-a",
              cpu: 2,
              memoryGiB: 4,
              systemDiskGiB: 50,
              dataDiskGiB: 100,
              status: found.status,
              pendingStatus: found.pendingStatus,
              address: found.address,
            })),
        );
      },
      submitReleaseInstance(id) {
        releasedIds.push(id);
        instances.delete(id);
        return Promise.resolve({ asyncTaskUUID: `td-${id}` });
      },
    },
    blob: {
      presign: (key) => Promise.resolve({ url: `https://blob.invalid/${key}` }),
      verifyExact: () => Promise.resolve(true),
    },
  };

  const env: DedicatedV1RuntimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_LIGHTNODE_IMAGE_UUID: "img-test",
    MOT_V1_LIGHTNODE_FIREWALL_UUID: "fw-test",
    MOT_V1_LIGHTNODE_SSH_KEY_UUID: "key-test",
    MOT_V1_BLOB_PREFIX: "mot-v1-test",
  };

  const orchestrator = new DedicatedV1Orchestrator(service, env, deps);

  return {
    store,
    billing,
    service,
    orchestrator,
    env,
    deps,
    instances,
    releasedIds,
    listCalls,
    advanceMs: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
}

Deno.test("DedicatedV1Sweeper: expired lease requests stop (never force-deletes unsaved world) and saved allocation auto-releases", async () => {
  const f = createSweepFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-sw-1",
    action: "balance_adjust",
    accountId: "acc-sw-1",
    amountMinor: 1000,
    reason: "test",
  });
  const svc = await f.service.createService({
    accountId: "acc-sw-1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "sub-sw-1",
  });
  const alloc = await f.service.startService({
    accountId: "acc-sw-1",
    serviceId: svc.serviceId,
    idempotencyKey: "start-sw-1",
  });
  await f.orchestrator.provisionAllocation(alloc.allocationId);
  const raw = (await f.service.getAllocationInternal(alloc.allocationId))!;
  const enrolled = await f.orchestrator.enrollAgent({
    allocationId: alloc.allocationId,
    instanceId: raw.instanceId!,
    enrollmentToken: raw.enrollmentToken!,
  });
  await f.service.markAgentReady(enrolled.agentToken);

  // Advance past 2-hour funded lease
  f.advanceMs(2 * 3600 * 1000 + 5000);
  const res1 = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );
  assert.deepEqual(res1.expiredLeaseStops, [alloc.allocationId]);
  assert.equal(f.releasedIds.length, 0); // MUST NOT force-delete unsaved world!
  assert.equal(f.instances.has(raw.instanceId!), true);

  // Second sweep while still stopping -> quarantined, still NOT deleted
  const res2 = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );
  assert.deepEqual(res2.quarantinedUnsaved, [alloc.allocationId]);
  assert.equal(f.releasedIds.length, 0);

  // Now agent uploads and commits snapshot -> stage becomes "saved"
  const bytes = new TextEncoder().encode("saved-world");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const prep = await f.orchestrator.prepareAgentSnapshot({
    agentToken: enrolled.agentToken,
    sha256: sha,
    sizeBytes: bytes.byteLength,
  });
  await f.orchestrator.commitAgentSnapshot({
    agentToken: enrolled.agentToken,
    revisionId: prep.revisionId,
    sha256: sha,
    sizeBytes: bytes.byteLength,
  });

  // Next sweep releases the saved VM and finalizes billing automatically
  const res3 = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );
  assert.deepEqual(res3.releasedSaved, [alloc.allocationId]);
  assert.equal(f.instances.size, 0);
  const finalAlloc = (await f.service.getAllocationInternal(alloc.allocationId))!;
  assert.equal(finalAlloc.stage, "released");
  assert.equal(finalAlloc.usage.finalized, true);
});

Deno.test("DedicatedV1Sweeper: legacy Taipei profile still enables orphan reporting without region profiles JSON", async () => {
  const f = createSweepFixture();
  // no active allocations; add one Taipei orphan and one Frankfurt orphan
  f.instances.set("ecs-orphan-tpe", {
    id: "ecs-orphan-tpe",
    name: "xmcl-d1-g9-tpe",
    status: "STARTED",
    pendingStatus: "NONE",
    address: "203.0.113.210",
    regionCode: "cn-taiwan-2",
    zoneCode: "cn-taiwan-2-a",
  });
  f.instances.set("ecs-orphan-fra", {
    id: "ecs-orphan-fra",
    name: "xmcl-d1-g9-fra",
    status: "STARTED",
    pendingStatus: "NONE",
    address: "203.0.113.211",
    regionCode: "ger-frankfurt-1",
    zoneCode: "ger-frankfurt-1-a",
  });

  const res = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );

  assert.deepEqual(res.reapedOrphanInstances, []);
  assert.deepEqual(res.unverifiedOrphans, ["ecs-orphan-tpe"]);
  assert.equal(f.instances.has("ecs-orphan-tpe"), true);
  assert.ok(
    f.listCalls.some((c) =>
      c.regionCode === "cn-taiwan-2" && c.zoneCode === "cn-taiwan-2-a"
    ),
  );
  assert.ok(
    !f.listCalls.some((c) =>
      c.regionCode === "ger-frankfurt-1" && c.zoneCode === "ger-frankfurt-1-a"
    ),
  );
  assert.equal(f.instances.has("ecs-orphan-fra"), true);
});

Deno.test("DedicatedV1Sweeper: cleans unused startup with 100% refund and only reports untracked xmcl-d1-* orphans", async () => {
  const f = createSweepFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-sw-2",
    action: "balance_adjust",
    accountId: "acc-sw-2",
    amountMinor: 1000,
    reason: "test",
  });
  const svc = await f.service.createService({
    accountId: "acc-sw-2",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "sub-sw-2",
  });
  const alloc = await f.service.startService({
    accountId: "acc-sw-2",
    serviceId: svc.serviceId,
    idempotencyKey: "start-sw-2",
  });
  await f.orchestrator.provisionAllocation(alloc.allocationId);

  // Seed one untracked orphan with our prefix and one unrelated VM
  f.instances.set("ecs-orphan-1", {
    id: "ecs-orphan-1",
    name: "xmcl-d1-g9-deadbeef",
    status: "STARTED",
    pendingStatus: "NONE",
    address: "203.0.113.200",
  });
  f.instances.set("ecs-foreign-1", {
    id: "ecs-foreign-1",
    name: "other-project-vm",
    status: "STARTED",
    pendingStatus: "NONE",
    address: "203.0.113.201",
  });

  // Advance 20 minutes past startup timeout (15 min)
  f.advanceMs(20 * 60_000);
  const res = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );

  assert.deepEqual(res.cleanedStuckStartups, [alloc.allocationId]);
  assert.deepEqual(res.reapedOrphanInstances, []);
  assert.deepEqual(res.unverifiedOrphans, ["ecs-orphan-1"]);
  assert.equal(f.instances.has("ecs-foreign-1"), true);
  assert.equal(f.instances.has("ecs-orphan-1"), true);
  // 100% of start reservation refunded (1000 - 399 base = 601)
  const bal = await f.billing.balance("acc-sw-2");
  assert.equal(bal.available.amountMinor, 601);
  assert.equal(bal.reserved.amountMinor, 0);
});

// Regressions for the December save audit. No network, cloud credentials or wall-clock waits.
async function runFixture(f = createSweepFixture(), ready = true) {
  const accountId = "save-test";
  await f.billing.applyAdminOperation({
    operationId: "seed", action: "balance_adjust", accountId, amountMinor: 5000, reason: "test",
  });
  const { serviceId } = await f.service.createService({
    accountId, offerId: "together-camp-tpe", offerVersion: 1, idempotencyKey: "create",
  });
  const { allocationId } = await f.service.startService({ accountId, serviceId, idempotencyKey: "start" });
  await f.orchestrator.provisionAllocation(allocationId);
  const allocation = async () => (await f.service.getAllocationInternal(allocationId))!;
  const service = async () => (await f.service.getService(accountId, serviceId)).service;
  const raw = await allocation();
  const { agentToken } = await f.orchestrator.enrollAgent({
    allocationId, instanceId: raw.instanceId!, enrollmentToken: raw.enrollmentToken!,
  });
  if (ready) await f.service.markAgentReady(agentToken);
  return {
    ...f, accountId, serviceId, allocationId, agentToken, allocation, owner: service,
    meta: { agentToken, sizeBytes: 2048, sha256: "a".repeat(64) },
    stop: () => f.service.stopService({ accountId, serviceId, idempotencyKey: "stop" }),
    tick: () => runDedicatedV1ScheduledSweep(f.service, f.orchestrator, f.env, f.deps, { now: f.now }),
  };
}

for (const idle of [false, true]) {
  Deno.test(`${idle ? "F: idle" : "A: manual"} signing failure fences world and bills only until stop`, async () => {
    const f = await runFixture();
    f.advanceMs(20 * 60_000);
    if (idle) await f.service.agentHeartbeat(f.agentToken, { stopReason: "idle_auto_stop", onlinePlayers: 0 });
    else await f.stop();
    const cutoff = f.now().toISOString();
    f.deps.blob!.presign = async () => { throw new Error("synthetic signing failure"); };
    await assert.rejects(f.orchestrator.prepareAgentSnapshot(f.meta), /synthetic signing failure/);
    f.advanceMs(29 * 60_000);
    await f.tick();
    assert.equal((await f.allocation()).usage.finalized, false);
    f.advanceMs(2 * 60_000);
    const swept = await f.tick();
    assert.deepEqual(swept.errors, []);
    assert.deepEqual(swept.quarantinedUnsaved, [f.allocationId]);
    assert.equal((await f.owner()).canonical, undefined);
    assert.equal((await f.owner()).saveStatus, "recovery_required");
    assert.equal((await f.owner()).activeAllocationId, f.allocationId);
    const held = await f.allocation();
    assert.ok(held.pendingUpload);
    assert.equal(held.stoppedAt, cutoff);
    assert.equal(held.usage.actualSeconds, 1200);
    assert.equal(held.usage.chargedMinor, 26);
    assert.equal(held.reservedMinor, 0);
    assert.equal((await f.billing.balance(f.accountId)).reserved.amountMinor, 0);
    f.advanceMs(99 * 60_000);
    await f.tick();
    assert.deepEqual((await f.allocation()).usage, held.usage);
    assert.equal(f.instances.size, 1);
    await assert.rejects(f.orchestrator.releaseAllocation(f.allocationId, { unusedStartup: true }));
    await assert.rejects(f.service.startService({ accountId: f.accountId, serviceId: f.serviceId, idempotencyKey: "again" }));
    const before = await f.billing.balance(f.accountId);
    // A legitimate same-generation retry can rescue the world after billing has closed.
    await f.orchestrator.commitAgentSnapshot({ ...f.meta, revisionId: held.pendingUpload.revisionId });
    await f.tick();
    assert.equal(f.instances.size, 0);
    assert.equal((await f.allocation()).stage, "released");
    assert.equal((await f.owner()).saveStatus, "saved");
    assert.deepEqual(await f.billing.balance(f.accountId), before);
  });
}

Deno.test("B: old verification completing after a newer generation cannot move canonical backwards", async () => {
  const f = await runFixture();
  const { revisionId } = await f.orchestrator.prepareAgentSnapshot(f.meta);
  // Reproduce the legacy forced release interleaving, even though the new release gate refuses it.
  const newer = { revisionId: "g2", generation: 2, allocationId: "new", blobKey: "g2.tar.gz",
    sizeBytes: 2048, sha256: "b".repeat(64), committedAt: f.now().toISOString() };
  await assert.rejects(f.service.commitAgentSnapshot({ ...f.meta, revisionId, verifyBlobExact: async () => {
    await f.store.transaction((state) => {
      const s = state.dedicatedV1Services.get(f.serviceId)!;
      s.activeAllocationId = newer.allocationId;
      s.generation = newer.generation;
      s.canonical = newer;
      const old = state.dedicatedV1Allocations.get(f.allocationId)!;
      old.stage = "released";
      old.usage.finalized = true;
    });
    return true;
  } }), /snapshot_allocation_inactive/);
  assert.deepEqual((await f.owner()).canonical, newer);
  assert.equal((await f.allocation()).stage, "released");
  await assert.rejects(f.service.markAgentReady(f.agentToken));
  await assert.rejects(f.service.agentHeartbeat(f.agentToken));
});

Deno.test("C: stop during enrollment wins over delayed ready and settles even when signing fails", async () => {
  const f = await runFixture(createSweepFixture(), false);
  await f.stop();
  await f.service.markAgentReady(f.agentToken);
  assert.equal((await f.allocation()).stage, "stopping");
  assert.equal((await f.service.agentHeartbeat(f.agentToken)).desiredState, "stop");
  f.deps.blob!.presign = async () => { throw new Error("signing failed"); };
  await assert.rejects(f.orchestrator.prepareAgentSnapshot(f.meta));
  f.advanceMs(48 * 3600_000);
  await f.tick();
  const held = await f.allocation();
  assert.ok(held.quarantinedAt);
  assert.equal(held.usage.finalized, true);
  assert.equal(held.usage.chargedMinor, 0);
  assert.equal(held.reservedMinor, 0);
  assert.equal(f.instances.size, 1);
});

Deno.test("D: checksum mismatch, DB rejection and lost commit acknowledgment have distinct outcomes", async () => {
  const f = await runFixture();
  const { revisionId } = await f.orchestrator.prepareAgentSnapshot(f.meta);
  const commit = { ...f.meta, revisionId };
  await assert.rejects(f.service.commitAgentSnapshot({ ...commit, verifyBlobExact: async () => false }), /snapshot_blob_verification_failed/);
  const transact = f.store.transaction.bind(f.store);
  f.store.transaction = async () => { throw new Error("db unavailable"); };
  await assert.rejects(f.orchestrator.commitAgentSnapshot(commit), /db unavailable/);
  assert.equal((await f.owner()).canonical, undefined);
  assert.equal((await f.allocation()).stage, "stopping");
  f.store.transaction = async (cb) => { await transact(cb); throw new Error("ack lost"); };
  await assert.rejects(f.orchestrator.commitAgentSnapshot(commit), /ack lost/);
  f.store.transaction = transact;
  assert.equal((await f.owner()).canonical?.revisionId, revisionId);
  const receipt = await f.orchestrator.commitAgentSnapshot(commit);
  assert.ok("canonicalRevisionId" in receipt && receipt.canonicalRevisionId === revisionId);
  await f.tick();
  assert.equal((await f.allocation()).stage, "released");
  assert.equal(f.releasedIds.length, 1);
});

Deno.test("E: a concurrent legitimate start between DB scan and provider list is never reaped", async () => {
  const f = createSweepFixture();
  const list = f.service.listNonTerminalAllocations.bind(f.service);
  let reads = 0;
  f.service.listNonTerminalAllocations = async () => {
    const snapshot = await list();
    if (++reads === 2) await runFixture(f);
    return snapshot;
  };
  const result = await runDedicatedV1ScheduledSweep(f.service, f.orchestrator, f.env, f.deps, { now: f.now });
  assert.equal((await list())[0].stage, "ready");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.unverifiedOrphans, []);
  assert.equal(f.instances.size, 1);
  assert.deepEqual(f.releasedIds, []);
});

Deno.test("only explicit JVM-never-started proof permits cleanup after enrollment", async () => {
  for (const jvmNeverStarted of [undefined, true]) {
    const f = await runFixture(createSweepFixture(), false);
    await f.service.reportAgentFailure(f.agentToken, { error: "test", jvmNeverStarted });
    f.advanceMs(31 * 60_000);
    const result = await f.tick();
    assert.deepEqual(result.errors, []);
    assert.equal(f.instances.size, jvmNeverStarted ? 0 : 1);
    assert.equal((await f.allocation()).stage, jvmNeverStarted ? "failed" : "stopping");
    assert.equal((await f.allocation()).usage.chargedMinor, 0);
    assert.equal((await f.billing.balance(f.accountId)).reserved.amountMinor, 0);
  }
});

Deno.test("crash save remains a rescue; selection requires owner, exact version, offline state and re-verification", async () => {
  const f = await runFixture();
  await f.service.reportAgentStopping(f.agentToken, "process_exited");
  const prep = await f.orchestrator.prepareAgentSnapshot(f.meta);
  assert.equal(prep.recoveryOnly, true);
  const { revisionId } = prep;
  await f.orchestrator.commitAgentSnapshot({ ...f.meta, revisionId });
  const owner = { serviceId: f.serviceId, accountId: f.accountId };
  const choice = { ...owner, expectedGeneration: 1, revisionId };
  await assert.rejects(f.orchestrator.selectRecoverySnapshot(choice), /recovery_state_changed/);
  await f.tick();
  assert.equal((await f.owner()).canonical, undefined);
  assert.equal((await f.owner()).saveStatus, "recovery_required");
  assert.equal(f.instances.size, 0);
  await assert.rejects(f.orchestrator.getWorldDownloadUrl(owner), /snapshot_not_found/);
  const rescue = await f.orchestrator.getWorldDownloadUrl({ ...owner, source: "recovery" });
  assert.equal(rescue.revisionId, revisionId);
  await assert.rejects(f.service.resetServiceWorld(owner), /recovery_required/);
  await assert.rejects(f.orchestrator.selectRecoverySnapshot({ ...choice, accountId: "other" }), /service_not_found/);
  await assert.rejects(f.orchestrator.selectRecoverySnapshot({ ...choice, expectedGeneration: 0 }), /recovery_state_changed/);
  await assert.rejects(f.orchestrator.selectRecoverySnapshot({ ...choice, revisionId: "unknown" }), /revision_unknown/);
  f.deps.blob!.verifyExact = async () => false;
  await assert.rejects(f.orchestrator.selectRecoverySnapshot(choice), /verification_failed/);
  assert.equal((await f.owner()).canonical, undefined);
  f.deps.blob!.verifyExact = async () => true;
  const selected = await f.orchestrator.selectRecoverySnapshot(choice);
  assert.equal(selected.canonical?.revisionId, revisionId);
  assert.equal(selected.saveStatus, undefined);
  assert.deepEqual(await f.orchestrator.selectRecoverySnapshot(choice), selected);
});

Deno.test("provider failure after release intent cannot extend charges or prevent retries", async () => {
  const f = await runFixture();
  f.advanceMs(61 * 60_000);
  await f.stop();
  const { revisionId } = await f.orchestrator.prepareAgentSnapshot(f.meta);
  await f.orchestrator.commitAgentSnapshot({ ...f.meta, revisionId });
  const remove = f.deps.lightnode!.submitReleaseInstance;
  f.deps.lightnode!.submitReleaseInstance = async () => {
    assert.equal((await f.allocation()).releaseIntent, "saved");
    throw new Error("provider offline");
  };
  assert.equal((await f.tick()).errors.length, 1);
  assert.equal((await f.allocation()).stage, "releasing");
  f.advanceMs(31 * 60_000);
  assert.equal((await f.tick()).errors.length, 1);
  const held = await f.allocation();
  assert.equal(held.usage.actualSeconds, 3660);
  assert.equal(held.reservedMinor, 0);
  const before = await f.billing.balance(f.accountId);
  f.deps.lightnode!.submitReleaseInstance = remove;
  assert.deepEqual((await f.tick()).errors, []);
  assert.equal((await f.allocation()).stage, "released");
  assert.deepEqual(await f.billing.balance(f.accountId), before);
});

Deno.test("legacy release with no save proof and missing provider receipt stays fenced", async () => {
  const f = await runFixture();
  await f.store.transaction((state) => {
    const a = state.dedicatedV1Allocations.get(f.allocationId)!;
    a.stage = "releasing";
    delete a.instanceId;
  });
  await f.tick();
  assert.equal((await f.allocation()).stage, "stopping");
  assert.equal((await f.owner()).saveStatus, "recovery_required");
  assert.equal(f.instances.size, 1);
});

Deno.test("heartbeat stop uses last confirmed time and cannot override a concurrent renewal", async () => {
  const f = await runFixture();
  const first = await f.allocation();
  f.advanceMs(70 * 60_000);
  await f.service.agentHeartbeat(f.agentToken);
  await f.service.requestStopBySystem(f.allocationId, "heartbeat_lost", first);
  assert.equal((await f.allocation()).stage, "ready");
  const last = f.now().toISOString();
  f.advanceMs(6 * 60_000);
  assert.deepEqual((await f.tick()).heartbeatStops, [f.allocationId]);
  assert.equal((await f.allocation()).stoppedAt, last);
  f.advanceMs(31 * 60_000);
  await f.tick();
  assert.equal((await f.allocation()).usage.actualSeconds, 4200);
  assert.equal(f.instances.size, 1);
});

Deno.test("manual stop with a forced JVM exit settles once and retains a downloadable rescue after cancellation", async () => {
  const f = await runFixture();
  const owner = { serviceId: f.serviceId, accountId: f.accountId };
  f.advanceMs(249_000);
  await f.stop();
  f.advanceMs(50_000);
  const meta = { ...f.meta, recoveryOnly: true };
  const { revisionId } = await f.orchestrator.prepareAgentSnapshot(meta);
  await f.orchestrator.commitAgentSnapshot({ ...meta, revisionId });
  const before = (await f.service.listServices(f.accountId)).services.find((s) => s.serviceId === f.serviceId)!;
  assert.equal(before.activeAllocation?.stage, "saved");
  assert.equal(before.activeAllocation?.savedRevisionId, revisionId);
  assert.equal(before.recoverySnapshot?.allocationId, f.allocationId);
  assert.equal(before.saveStatus, "recovery_required");
  await f.tick();
  await f.tick();
  assert.equal(f.releasedIds.length, 1);
  assert.equal((await f.allocation()).usage.actualSeconds, 249);
  assert.equal((await f.billing.balance(f.accountId)).reserved.amountMinor, 0);
  await f.service.cancelService(owner);
  const after = (await f.service.listServices(f.accountId)).services.find((s) => s.serviceId === f.serviceId)!;
  assert.equal(after.status, "cancelled");
  assert.equal(after.recoverySnapshot?.revisionId, revisionId);
  assert.equal(after.canonical, undefined);
  const rescue = await f.orchestrator.getWorldDownloadUrl({ ...owner, source: "recovery" });
  assert.equal(rescue.source, "recovery");
  assert.equal(rescue.revisionId, revisionId);
  await assert.rejects(f.orchestrator.getWorldDownloadUrl(owner), /snapshot_not_found/);
  await assert.rejects(f.orchestrator.selectRecoverySnapshot({ ...owner, expectedGeneration: 1, revisionId }), /recovery_state_changed/);
});

Deno.test("HTTP stopping, rescue acknowledgment, export and owner-confirmed selection", async () => {
  const f = await runFixture();
  const auth = async () => ({ sessions: { verify: async () => ({
    accountId: f.accountId, sessionId: "synthetic", scopes: ["account:read", "account:write"],
  }) } }) as never;
  const app = createDedicatedRentalV1Routes(f.service, auth, f.deps);
  const base = `/v1/dedicated-rental/services/${f.serviceId}`;
  const headers = { authorization: "Bearer synthetic", "content-type": "application/json" };
  const agent = (path: string, payload: unknown) => app.request(`/internal/dedicated-v1/${path}`, {
    method: "POST", headers: { ...headers, authorization: `Bearer ${f.agentToken}` }, body: JSON.stringify(payload),
  });
  assert.equal((await agent("stopping", { stopReason: "process_exited" })).status, 200);
  const meta = { sha256: f.meta.sha256, sizeBytes: f.meta.sizeBytes, recoveryOnly: true };
  const prep = await agent("snapshot/prepare", meta);
  assert.equal(prep.status, 200);
  const grant = await prep.json();
  assert.equal(grant.recoveryOnly, true);
  const revisionId = grant.revisionId;
  for (let i = 0; i < 2; i++) {
    const commit = await agent("snapshot/commit", { ...meta, revisionId });
    assert.deepEqual(await commit.json(), { ok: true, recoveryOnly: true, recoveryRevisionId: revisionId });
  }
  await f.tick();
  const dl = await app.request(`${base}/world/download?source=recovery`, { headers });
  assert.equal((await dl.json()).revisionId, revisionId);
  const select = (acknowledgeUnverifiedWorld: boolean) => app.request(`${base}/world/recovery/select`, {
    headers, method: "POST", body: JSON.stringify({ expectedGeneration: 1, revisionId, acknowledgeUnverifiedWorld }),
  });
  assert.equal((await select(false)).status, 400);
  assert.equal((await select(true)).status, 200);
  assert.equal((await f.owner()).canonical?.revisionId, revisionId);
});

Deno.test("lost instance receipt cannot assert absence from metadata, retry settles the original duration", async () => {
  const f = await runFixture();
  f.advanceMs(62 * 60_000);
  const { revisionId } = await f.orchestrator.prepareAgentSnapshot(f.meta);
  await f.orchestrator.commitAgentSnapshot({ ...f.meta, revisionId });
  await f.store.transaction((state) => { delete state.dedicatedV1Allocations.get(f.allocationId)!.instanceId; });
  await assert.rejects(f.orchestrator.releaseAllocation(f.allocationId), /identity_unknown/);
  assert.equal(f.instances.size, 1);
  assert.equal((await f.allocation()).usage.finalized, false);
  f.instances.clear();
  await f.tick();
  assert.equal((await f.allocation()).usage.actualSeconds, 3720);
  assert.equal((await f.allocation()).stage, "released");
});
