import assert from "node:assert/strict";
import { Hono } from "hono";
import { BillingService } from "./billing.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";
import { createProductionApp } from "./productionComposition.ts";
import type { AppEnv } from "./types.ts";

function setupService() {
  let clock = Date.parse("2026-12-10T10:00:00.000Z");
  let seq = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  const dedicated = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  return {
    store,
    billing,
    dedicated,
    advanceSeconds: (s: number) => {
      clock += s * 1000;
    },
  };
}

Deno.test("DedicatedRentalV1Service: subscribe -> reserve on start -> stop -> 1h minimum settlement & refund", async () => {
  const { billing, dedicated } = setupService();

  // Top up $10.00 (1000 minor)
  await billing.applyAdminOperation({
    operationId: "op-fund-1",
    action: "balance_adjust",
    accountId: "acc-1",
    amountMinor: 1000,
    reason: "staging test credit",
  });

  // Subscribe ($4.99 base fee)
  const svc = await dedicated.createService({
    accountId: "acc-1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "My Taipei SMP",
    idempotencyKey: "sub-1",
  });
  assert.equal(svc.status, "active");
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 501);

  // Idempotent replay returns exact same service without charging again
  const svcReplay = await dedicated.createService({
    accountId: "acc-1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "My Taipei SMP",
    idempotencyKey: "sub-1",
  });
  assert.equal(svcReplay.serviceId, svc.serviceId);
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 501);

  // Start reserves 2 hours = $0.50 (50 minor)
  const alloc = await dedicated.startService({
    accountId: "acc-1",
    serviceId: svc.serviceId,
    idempotencyKey: "start-1",
  });
  assert.equal(alloc.generation, 1);
  assert.equal(alloc.stage, "creating");
  assert.equal(alloc.reservedMinor, 50);
  const afterStart = await billing.balance("acc-1");
  assert.equal(afterStart.available.amountMinor, 451);
  assert.equal(afterStart.reserved.amountMinor, 50);

  // Duplicate concurrent start while active is refused
  await assert.rejects(
    () =>
      dedicated.startService({
        accountId: "acc-1",
        serviceId: svc.serviceId,
        idempotencyKey: "start-2",
      }),
    /dedicated_allocation_already_active/,
  );

  // Stop marks desiredState=stop
  const stopped = await dedicated.stopService({
    accountId: "acc-1",
    serviceId: svc.serviceId,
    idempotencyKey: "stop-1",
  });
  assert.equal(stopped.desiredState, "stop");

  // Finalize after 15 minutes (900s) actual gameplay -> 1h minimum = 25 minor charged, 25 minor released
  const fin = await dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 900,
    terminalStage: "released",
  });
  assert.equal(fin.charged.amountMinor, 25);
  assert.equal(fin.releasedReservation.amountMinor, 25);
  assert.equal(fin.allocation.usage.actualSeconds, 900);
  assert.equal(fin.allocation.usage.minimumAdjustmentSeconds, 2700);
  assert.equal(fin.allocation.usage.finalized, true);

  const afterRelease = await billing.balance("acc-1");
  assert.equal(afterRelease.available.amountMinor, 476); // 1000 - 499 - 25
  assert.equal(afterRelease.reserved.amountMinor, 0);

  // Finalizing again is idempotent
  const finAgain = await dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 900,
    terminalStage: "released",
  });
  assert.equal(finAgain.releasedReservation.amountMinor, 0);
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 476);
});

Deno.test("DedicatedRentalV1Service: failed start before readiness charges $0 and refunds 100% of reservation", async () => {
  const { billing, dedicated } = setupService();
  await billing.applyAdminOperation({
    operationId: "op-fund-2",
    action: "balance_adjust",
    accountId: "acc-2",
    amountMinor: 600,
    reason: "test",
  });
  const svc = await dedicated.createService({
    accountId: "acc-2",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "sub-2",
  });
  const alloc = await dedicated.startService({
    accountId: "acc-2",
    serviceId: svc.serviceId,
    idempotencyKey: "start-fail",
  });
  const fin = await dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: false,
    actualSeconds: 0,
    terminalStage: "failed",
  });
  assert.equal(fin.charged.amountMinor, 0);
  assert.equal(fin.releasedReservation.amountMinor, 50);
  const bal = await billing.balance("acc-2");
  assert.equal(bal.available.amountMinor, 101); // 600 - 499
  assert.equal(bal.reserved.amountMinor, 0);
});

Deno.test("DedicatedRentalV1Service: cumulative fractional rounding across 90-minute sessions", async () => {
  const { billing, dedicated } = setupService();
  await billing.applyAdminOperation({
    operationId: "op-fund-3",
    action: "balance_adjust",
    accountId: "acc-3",
    amountMinor: 1000,
    reason: "test",
  });
  const svc = await dedicated.createService({
    accountId: "acc-3",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    idempotencyKey: "sub-3",
  });

  // Session 1: 90 min = 5400s -> 25 * 5400 / 3600 = 37.5 minor -> half-up rounds to 38
  const a1 = await dedicated.startService({
    accountId: "acc-3",
    serviceId: svc.serviceId,
    idempotencyKey: "s1",
  });
  const f1 = await dedicated.finalizeAllocation({
    allocationId: a1.allocationId,
    reachedReadiness: true,
    actualSeconds: 5400,
    terminalStage: "released",
  });
  assert.equal(f1.charged.amountMinor, 38);

  // Session 2: 90 min = 5400s -> cumulative 75.0 minor -> second session charges 37 (no double rounding!)
  const a2 = await dedicated.startService({
    accountId: "acc-3",
    serviceId: svc.serviceId,
    idempotencyKey: "s2",
  });
  const f2 = await dedicated.finalizeAllocation({
    allocationId: a2.allocationId,
    reachedReadiness: true,
    actualSeconds: 5400,
    terminalStage: "released",
  });
  assert.equal(f2.charged.amountMinor, 37);
  assert.equal(f1.charged.amountMinor + f2.charged.amountMinor, 75);
});

Deno.test("DedicatedRentalV1 routes are gated off by default in production and active when MOT_V1_ENABLED=true", async () => {
  const prodApp = createProductionApp(undefined, {
    XMCL_DEPLOYMENT_ENVIRONMENT: "production",
  });
  const prodRes = await prodApp.request("/v1/dedicated-rental/offers");
  assert.equal(prodRes.status, 404);

  const stagingApp = createProductionApp(undefined, {
    XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
    MOT_V1_ENABLED: "true",
  });
  // Mounted and enforces XMCL auth (401 without token, not 404)
  const prevMot = Deno.env.get("MOT_V1_ENABLED");
  Deno.env.set("MOT_V1_ENABLED", "true");
  try {
    const stagingRes = await stagingApp.request(
      "/v1/dedicated-rental/offers",
      undefined,
      { XMCL_DEPLOYMENT_ENVIRONMENT: "staging", MOT_V1_ENABLED: "true" } as any,
    );
    assert.equal(stagingRes.status, 401);
  } finally {
    if (prevMot === undefined) Deno.env.delete("MOT_V1_ENABLED");
    else Deno.env.set("MOT_V1_ENABLED", prevMot);
  }

  // Authenticated route smoke test with injected service
  const { billing, dedicated } = setupService();
  await billing.applyAdminOperation({
    operationId: "op-route-1",
    action: "balance_adjust",
    accountId: "acc-route",
    amountMinor: 1000,
    reason: "test",
  });
  const app = new Hono<AppEnv>();
  const fakeResolve = () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId: "acc-route",
            sessionId: "sess-1",
            scopes: ["account:read", "account:write"],
          }),
      },
    }) as any;
  app.route("/", createDedicatedRentalV1Routes(dedicated, fakeResolve));

  const offersRes = await app.request("/v1/dedicated-rental/offers", {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(offersRes.status, 200);
  const offersBody = await offersRes.json();
  assert.equal(offersBody.offers.length, 1);
  assert.equal(offersBody.offers[0].offerId, "dedicated-tpe-4g");

  const createRes = await app.request("/v1/dedicated-rental/services", {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "idempotency-key": "req-create-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ offerId: "dedicated-tpe-4g", offerVersion: 1 }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  const startRes = await app.request(
    `/v1/dedicated-rental/services/${created.serviceId}/start`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "idempotency-key": "req-start-1",
      },
    },
  );
  assert.equal(startRes.status, 202);

  const stopRes = await app.request(
    `/v1/dedicated-rental/services/${created.serviceId}/stop`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "idempotency-key": "req-stop-1",
      },
    },
  );
  assert.equal(stopRes.status, 202);
});
