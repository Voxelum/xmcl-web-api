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

Deno.test("DedicatedV1Sweeper: legacy Taipei profile still enables orphan reaping without region profiles JSON", async () => {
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

  assert.deepEqual(res.reapedOrphanInstances, ["ecs-orphan-tpe"]);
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

Deno.test("DedicatedV1Sweeper: cleans stuck pre-ready startup with 100% refund and reaps untracked xmcl-d1-* orphans only", async () => {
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
  assert.deepEqual(res.reapedOrphanInstances, ["ecs-orphan-1"]);
  // Unrelated VM is untouched
  assert.equal(f.instances.has("ecs-foreign-1"), true);
  assert.equal(f.instances.has("ecs-orphan-1"), false);
  // 100% of start reservation refunded (1000 - 499 base = 501)
  const bal = await f.billing.balance("acc-sw-2");
  assert.equal(bal.available.amountMinor, 501);
  assert.equal(bal.reserved.amountMinor, 0);
});
