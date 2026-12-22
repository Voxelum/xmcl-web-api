import assert from "node:assert/strict";
import { BillingService } from "./billing.ts";
import { MemoryBillingStore } from "./ledger.ts";
import {
  DedicatedRentalV1Service,
  FAILED_START_WINDOW_MS,
  MAX_WORLD_DOWNLOADS_PER_DAY,
} from "./dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import { runDedicatedV1ScheduledSweep } from "./dedicatedV1Sweeper.ts";
import { WaffoService } from "./waffo.ts";
import { AccountError } from "./account.ts";

function createGuardrailFixture() {
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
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

  const instances = new Map<string, { id: string; name: string; status: string }>();
  const releasedIds: string[] = [];

  const deps: DedicatedV1RuntimeDeps = {
    now: () => new Date(clock),
    lightnode: {
      submitCreateInstance(input) {
        const id = `ecs-gr-${++seq}`;
        instances.set(id, { id, name: input.instanceName, status: "STARTED" });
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
          pendingStatus: "NONE",
          address: `203.0.113.${seq % 200}`,
        });
      },
      listInstances() {
        return Promise.resolve([]);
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
    advanceMs: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
}

Deno.test("Guardrail 1: failed-start anti-abuse 429 cooldown and reset after modpack update", async () => {
  const f = createGuardrailFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-g1",
    action: "balance_adjust",
    accountId: "acc-g1",
    amountMinor: 5000,
    reason: "test",
  });
  const svc = await f.service.createService({
    accountId: "acc-g1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "svc-g1",
  });

  // 3 pre-ready failures within 60 minutes
  for (let i = 1; i <= 3; i++) {
    const alloc = await f.service.startService({
      accountId: "acc-g1",
      serviceId: svc.serviceId,
      idempotencyKey: `start-g1-${i}`,
    });
    await f.service.finalizeAllocation({
      allocationId: alloc.allocationId,
      reachedReadiness: false,
      actualSeconds: 0,
      terminalStage: "failed",
    });
    f.advanceMs(60_000);
  }

  // 4th start within 60 minutes -> 429 dedicated_start_rate_limited
  await assert.rejects(
    () =>
      f.service.startService({
        accountId: "acc-g1",
        serviceId: svc.serviceId,
        idempotencyKey: "start-g1-4",
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 429 &&
      err.code === "dedicated_start_rate_limited",
  );

  // Updating modpack clears cooldown and allows immediate retry
  await f.service.setServiceModpack({
    accountId: "acc-g1",
    serviceId: svc.serviceId,
    modpack: {
      minecraftVersion: "1.21.4",
      loader: {
        kind: "vanilla",
        jarUrl: "https://piston-data.mojang.com/v1/objects/test/server.jar",
      },
      remoteMods: [],
      updatedAt: f.now().toISOString(),
    },
  });
  const afterFix = await f.service.startService({
    accountId: "acc-g1",
    serviceId: svc.serviceId,
    idempotencyKey: "start-g1-after-fix",
  });
  assert.equal(afterFix.stage, "creating");

  // Clean up and verify time-window expiry also clears cooldown
  await f.service.finalizeAllocation({
    allocationId: afterFix.allocationId,
    reachedReadiness: false,
    actualSeconds: 0,
    terminalStage: "failed",
  });
  f.advanceMs(FAILED_START_WINDOW_MS + 1000);
  const afterWindow = await f.service.startService({
    accountId: "acc-g1",
    serviceId: svc.serviceId,
    idempotencyKey: "start-g1-after-window",
  });
  assert.equal(afterWindow.stage, "creating");
});

Deno.test("Guardrail 2: world-download egress rate limit (429 on 4th call in 24h)", async () => {
  const f = createGuardrailFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-g2",
    action: "balance_adjust",
    accountId: "acc-g2",
    amountMinor: 5000,
    reason: "test",
  });
  const svc = await f.service.createService({
    accountId: "acc-g2",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "svc-g2",
  });
  // Seed a canonical snapshot directly on the service
  await f.store.transaction((state) => {
    const rec = state.dedicatedV1Services.get(svc.serviceId)!;
    rec.canonical = {
      revisionId: "rev-g2-1",
      allocationId: "dalloc-g2-1",
      generation: 1,
      blobKey: "mot-v1-test/world-g2.tar.gz",
      sha256: "a".repeat(64),
      sizeBytes: 1024,
      committedAt: f.now().toISOString(),
    };
  });

  for (let i = 0; i < MAX_WORLD_DOWNLOADS_PER_DAY; i++) {
    const res = await f.orchestrator.getWorldDownloadUrl({
      accountId: "acc-g2",
      serviceId: svc.serviceId,
    });
    assert.ok(res.url.includes("world-g2.tar.gz"));
  }

  // 4th download within 24h -> 429 world_download_rate_limited
  await assert.rejects(
    () =>
      f.orchestrator.getWorldDownloadUrl({
        accountId: "acc-g2",
        serviceId: svc.serviceId,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 429 &&
      err.code === "world_download_rate_limited",
  );

  // After 24h -> allowed again
  f.advanceMs(24 * 60 * 60_000 + 1000);
  const nextDay = await f.orchestrator.getWorldDownloadUrl({
    accountId: "acc-g2",
    serviceId: svc.serviceId,
  });
  assert.ok(nextDay.url.includes("world-g2.tar.gz"));
});

Deno.test("Guardrail 3: quarantine and settle unsaved stops without DELETE; stop ready past 24h TTL", async () => {
  const f = createGuardrailFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-g3",
    action: "balance_adjust",
    accountId: "acc-g3",
    amountMinor: 50000,
    reason: "test",
  });
  const svc1 = await f.service.createService({
    accountId: "acc-g3",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "svc-g3-1",
  });
  const alloc1 = await f.service.startService({
    accountId: "acc-g3",
    serviceId: svc1.serviceId,
    idempotencyKey: "start-g3-1",
  });
  await f.orchestrator.provisionAllocation(alloc1.allocationId);
  const raw1 = (await f.service.getAllocationInternal(alloc1.allocationId))!;
  const enrolled1 = await f.orchestrator.enrollAgent({
    allocationId: alloc1.allocationId,
    instanceId: raw1.instanceId!,
    enrollmentToken: raw1.enrollmentToken!,
  });
  await f.service.markAgentReady(enrolled1.agentToken);

  // Request stop and advance 31 minutes -> settle usage, but retain world ownership
  await f.service.requestStopBySystem(alloc1.allocationId, "test_stop");
  f.advanceMs(31 * 60_000);
  const resStop = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );
  assert.deepEqual(resStop.forceReleasedStuckStopping, []);
  assert.deepEqual(resStop.quarantinedUnsaved, [alloc1.allocationId]);
  assert.equal(f.releasedIds.includes(raw1.instanceId!), false);
  const held = await f.service.getAllocationInternal(alloc1.allocationId);
  assert.equal(held?.stage, "stopping");
  assert.ok(held?.quarantinedAt);
  assert.equal(held.usage.finalized, true);
  assert.equal(held.reservedMinor, 0);

  // Second service: ready allocation past 24h maxAllocationTtlMs -> system stop
  const svc2 = await f.service.createService({
    accountId: "acc-g3",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "svc-g3-2",
  });
  const alloc2 = await f.service.startService({
    accountId: "acc-g3",
    serviceId: svc2.serviceId,
    idempotencyKey: "start-g3-2",
  });
  await f.orchestrator.provisionAllocation(alloc2.allocationId);
  const raw2 = (await f.service.getAllocationInternal(alloc2.allocationId))!;
  const enrolled2 = await f.orchestrator.enrollAgent({
    allocationId: alloc2.allocationId,
    instanceId: raw2.instanceId!,
    enrollmentToken: raw2.enrollmentToken!,
  });
  await f.service.markAgentReady(enrolled2.agentToken);

  // Extend lease far into the future so only maxAllocationTtlMs triggers
  await f.store.transaction((state) => {
    const a = state.dedicatedV1Allocations.get(alloc2.allocationId)!;
    a.leaseExpiresAt = new Date(f.now().getTime() + 48 * 3600_000).toISOString();
  });

  f.advanceMs(24 * 60 * 60_000 + 1000);
  const resTtl = await runDedicatedV1ScheduledSweep(
    f.service,
    f.orchestrator,
    f.env,
    f.deps,
    { now: f.now },
  );
  assert.deepEqual(resTtl.maxTtlStops, [alloc2.allocationId]);
  const updated2 = await f.service.getAllocationInternal(alloc2.allocationId);
  assert.equal(updated2?.desiredState, "stop");
  assert.equal(updated2?.stage, "stopping");
});

Deno.test("Guardrail 4: tier-based viewDistance and maxPlayers egress caps", async () => {
  const f = createGuardrailFixture();
  await f.billing.applyAdminOperation({
    operationId: "fund-g4",
    action: "balance_adjust",
    accountId: "acc-g4",
    amountMinor: 5000,
    reason: "test",
  });
  const campSvc = await f.service.createService({
    accountId: "acc-g4",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "svc-g4-camp",
  });

  // Camp tier allows up to viewDistance=10, maxPlayers=10
  const okCamp = await f.service.updateServiceSettings({
    accountId: "acc-g4",
    serviceId: campSvc.serviceId,
    serverSettings: { viewDistance: 10, maxPlayers: 10 },
  });
  assert.equal(okCamp.serverSettings?.viewDistance, 10);
  assert.equal(okCamp.serverSettings?.maxPlayers, 10);

  // Exceeding camp caps -> 422 invalid_server_settings
  await assert.rejects(
    () =>
      f.service.updateServiceSettings({
        accountId: "acc-g4",
        serviceId: campSvc.serviceId,
        serverSettings: { viewDistance: 12 },
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "invalid_server_settings",
  );
  await assert.rejects(
    () =>
      f.service.updateServiceSettings({
        accountId: "acc-g4",
        serviceId: campSvc.serviceId,
        serverSettings: { maxPlayers: 15 },
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "invalid_server_settings",
  );
});

Deno.test("Guardrail 5: Waffo minimum top-up floor ($5.00 / 500 minor units)", async () => {
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
  });
  const waffo = new WaffoService(
    billing,
    {
      createCheckout: ({ orderId }) =>
        Promise.resolve({
          providerOrderId: `wf_${orderId}`,
          approvalUrl: `https://checkout.invalid/${orderId}`,
        }),
    },
    { verify: () => { throw new Error("unused"); } },
    { storeId: "store-test", environment: "test" },
  );

  // Below $5.00 -> 422 top_up_below_minimum
  await assert.rejects(
    () =>
      waffo.createOrder({
        accountId: "acc-g5",
        idempotencyKey: "ord-low-1",
        amountMinor: 499,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "top_up_below_minimum",
  );

  // At $5.00 (500 minor) -> accepted
  const okOrder = await waffo.createOrder({
    accountId: "acc-g5",
    idempotencyKey: "ord-ok-1",
    amountMinor: 500,
  });
  assert.equal(okOrder.status, "pending");
});
