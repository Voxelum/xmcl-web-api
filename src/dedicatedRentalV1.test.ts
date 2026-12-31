import assert from "node:assert/strict";
import { Hono } from "hono";
import { AccountError } from "./account.ts";
import { BillingService } from "./billing.ts";
import { MemoryBillingStore } from "./ledger.ts";
import {
  assertCatalogCostCoverage,
  computeCostCoveredHourlyMinor,
  DedicatedRentalV1Service,
  DEFAULT_DEDICATED_V1_OFFERS,
  DEFAULT_PROVIDER_COST_BY_OFFER_ID,
  estimateSessionGrossContributionMinor,
  recommendDedicatedV1Region,
  resolveDedicatedV1RegionAvailability,
  sanitizeSubdomainCandidate,
  validateSubdomainLabel,
} from "./dedicatedRentalV1.ts";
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

Deno.test("stop verifies lost commit acknowledgment and concurrent retries freeze cutoff", async () => {
  const { store, billing, dedicated, advanceSeconds } = setupService();
  const accountId = "stop-test";
  await billing.applyAdminOperation({
    accountId, operationId: "credit", action: "balance_adjust", amountMinor: 1000, reason: "test",
  });
  const { serviceId } = await dedicated.createService({
    accountId, offerId: "dedicated-tpe-4g", offerVersion: 1, name: "SMP", idempotencyKey: "sub",
  });
  const { generation } = await dedicated.startService({ accountId, serviceId, idempotencyKey: "start" });
  const input = { accountId, serviceId, generation, idempotencyKey: "stop" };
  const transaction = store.transaction.bind(store);
  store.transaction = async () => { throw new Error("not committed"); };
  await assert.rejects(dedicated.stopService(input), /not committed/);
  store.transaction = async (callback) => {
    await transaction(callback);
    throw new Error("ack lost");
  };
  const first = await dedicated.stopService(input);
  assert.ok(first.stoppedAt);
  store.transaction = transaction;
  advanceSeconds(90);
  const retries = await Promise.all(["stop", "other", "other"].map((idempotencyKey) =>
    dedicated.stopService({ ...input, idempotencyKey })
  ));
  for (const result of retries) assert.deepEqual(result, first);
});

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

  // Subscribe ($3.99 base fee)
  const svc = await dedicated.createService({
    accountId: "acc-1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "My Taipei SMP",
    idempotencyKey: "sub-1",
  });
  assert.equal(svc.status, "active");
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 601);

  // Idempotent replay returns exact same service without charging again
  const svcReplay = await dedicated.createService({
    accountId: "acc-1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "My Taipei SMP",
    idempotencyKey: "sub-1",
  });
  assert.equal(svcReplay.serviceId, svc.serviceId);
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 601);

  // Start reserves 2 hours = $0.52 (52 minor at 26 minor/hr)
  const alloc = await dedicated.startService({
    accountId: "acc-1",
    serviceId: svc.serviceId,
    idempotencyKey: "start-1",
  });
  assert.equal(alloc.generation, 1);
  assert.equal(alloc.stage, "creating");
  assert.equal(alloc.reservedMinor, 52);
  const afterStart = await billing.balance("acc-1");
  assert.equal(afterStart.available.amountMinor, 549);
  assert.equal(afterStart.reserved.amountMinor, 52);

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

  // Finalize after 15 minutes (900s) actual gameplay -> 1h minimum = 26 minor charged, 26 minor released
  const fin = await dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 900,
    terminalStage: "released",
  });
  assert.equal(fin.charged.amountMinor, 26);
  assert.equal(fin.releasedReservation.amountMinor, 26);
  assert.equal(fin.allocation.usage.actualSeconds, 900);
  assert.equal(fin.allocation.usage.minimumAdjustmentSeconds, 2700);
  assert.equal(fin.allocation.usage.finalized, true);

  const afterRelease = await billing.balance("acc-1");
  assert.equal(afterRelease.available.amountMinor, 575); // 1000 - 399 - 26
  assert.equal(afterRelease.reserved.amountMinor, 0);

  // Finalizing again is idempotent
  const finAgain = await dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 900,
    terminalStage: "released",
  });
  assert.equal(finAgain.releasedReservation.amountMinor, 0);
  assert.equal((await billing.balance("acc-1")).available.amountMinor, 575);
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
  assert.equal(fin.releasedReservation.amountMinor, 52);
  const bal = await billing.balance("acc-2");
  assert.equal(bal.available.amountMinor, 201); // 600 - 399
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
  // SJC Camp is 21 minor/hr (odd -> 90m = 31.5 minor, exercising cumulative half-up rounding)
  const svc = await dedicated.createService({
    accountId: "acc-3",
    offerId: "together-camp-sjc",
    offerVersion: 1,
    idempotencyKey: "sub-3",
  });

  // Session 1: 90 min = 5400s -> 21 * 5400 / 3600 = 31.5 minor -> half-up rounds to 32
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
  assert.equal(f1.charged.amountMinor, 32);

  // Session 2: 90 min = 5400s -> cumulative 63.0 minor -> second session charges 31 (no double rounding!)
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
  assert.equal(f2.charged.amountMinor, 31);
  assert.equal(f1.charged.amountMinor + f2.charged.amountMinor, 63);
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
  assert.equal(offersBody.offers.length, 15);
  assert.ok(
    offersBody.offers.some((o: { offerId: string }) =>
      o.offerId === "together-camp-tpe"
    ),
  );
  assert.ok(
    offersBody.offers.some((o: { offerId: string }) =>
      o.offerId === "together-village-gru"
    ),
  );

  // Legacy offerId alias ("dedicated-tpe-4g") still resolves cleanly to Camp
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
  assert.equal(created.offer.offerId, "together-camp-tpe");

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

Deno.test("DedicatedRentalV1 catalog prices satisfy server-side cost coverage formula across all 5 regions", () => {
  assert.equal(DEFAULT_DEDICATED_V1_OFFERS.length, 15);
  assert.doesNotThrow(() =>
    assertCatalogCostCoverage(
      DEFAULT_DEDICATED_V1_OFFERS,
      DEFAULT_PROVIDER_COST_BY_OFFER_ID,
      { billingGranularity: "per_second" },
    )
  );
  for (const offer of DEFAULT_DEDICATED_V1_OFFERS) {
    const providerCost = DEFAULT_PROVIDER_COST_BY_OFFER_ID[offer.offerId];
    const minCovered = computeCostCoveredHourlyMinor({
      providerHourlyCostMinor: providerCost,
      billingGranularity: "per_second",
    });
    assert.ok(
      offer.hourlyMinor >= minCovered,
      `${offer.offerId} below cost floor (${offer.hourlyMinor} < ${minCovered})`,
    );
    const oneHourContribution = estimateSessionGrossContributionMinor({
      hourlyMinor: offer.hourlyMinor,
      providerHourlyCostMinor: providerCost,
      playHours: 1,
      billingGranularity: "per_second",
    });
    assert.ok(
      oneHourContribution > 0,
      `${offer.offerId} one-hour contribution must be > 0`,
    );
    assert.ok(
      offer.recommendedPlayers && offer.recommendedPlayers.trim().length > 0,
      `${offer.offerId} must define recommendedPlayers`,
    );
    assert.ok(
      offer.description && offer.description.trim().length > 0,
      `${offer.offerId} must define description`,
    );
  }
});

Deno.test("estimateSessionGrossContributionMinor uses playHours+1 provider billing model", () => {
  const oneHour = estimateSessionGrossContributionMinor({
    hourlyMinor: 25,
    providerHourlyCostMinor: 6,
    playHours: 1,
  });
  const twoHours = estimateSessionGrossContributionMinor({
    hourlyMinor: 25,
    providerHourlyCostMinor: 6,
    playHours: 2,
  });
  // 1h => revenueAfterFee=21, provider=12, overhead=2 => 7
  assert.equal(oneHour, 7);
  // 2h => revenueAfterFee=42, provider=18, overhead=2 => 22
  assert.equal(twoHours, 22);
});

Deno.test("resolveDedicatedV1RegionAvailability honors shared ssh key fallback", () => {
  const fraOffer = DEFAULT_DEDICATED_V1_OFFERS.find((o) =>
    o.offerId === "together-camp-fra"
  )!;
  const resolved = resolveDedicatedV1RegionAvailability([fraOffer], {
    regionProfiles: {
      "ger-frankfurt-1": {
        enabled: true,
        imageResourceUUID: "img-fra",
        firewallUUID: "fw-fra",
      },
    },
    defaultSshKeyUUID: "shared-ssh-key",
  });
  assert.equal(resolved[0].availabilityStatus, "available");
});

Deno.test("DedicatedRentalV1Service rejects coming_soon region offers", async () => {
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, { currency: "USD", rates: [] });
  await billing.applyAdminOperation({
    operationId: "op-region-unavailable-fund",
    action: "balance_adjust",
    accountId: "acc-region-unavailable",
    amountMinor: 2000,
    reason: "test",
  });
  const dedicated = new DedicatedRentalV1Service(store, {
    offers: [
      {
        ...DEFAULT_DEDICATED_V1_OFFERS.find((o) =>
          o.offerId === "together-camp-fra"
        )!,
        availabilityStatus: "coming_soon",
      },
    ],
  });
  await assert.rejects(
    () =>
      dedicated.createService({
        accountId: "acc-region-unavailable",
        offerId: "together-camp-fra",
        offerVersion: 1,
        idempotencyKey: "create-coming-soon",
      }),
    /dedicated_region_unavailable/,
  );
});

Deno.test("DedicatedRentalV1 subdomain sanitization, validation, and first-come-first-served uniqueness", async () => {
  // Sanitization edge cases
  assert.equal(
    sanitizeSubdomainCandidate("My_Cool SMP 2026!"),
    "my-cool-smp-2026",
  );
  assert.equal(
    sanitizeSubdomainCandidate("  ---Alpha__Beta---  "),
    "alpha-beta",
  );
  assert.equal(sanitizeSubdomainCandidate("我的服务器 survival"), "survival");
  assert.equal(sanitizeSubdomainCandidate("我的服务器"), undefined);
  assert.equal(sanitizeSubdomainCandidate("ab"), undefined); // too short (<3)
  assert.equal(sanitizeSubdomainCandidate("api-staging"), undefined); // reserved
  assert.equal(sanitizeSubdomainCandidate("WWW"), undefined); // reserved
  assert.equal(
    sanitizeSubdomainCandidate("a".repeat(40)),
    "a".repeat(32),
  );

  // Validation errors
  assert.equal(validateSubdomainLabel("  My-SMP-1  "), "my-smp-1");
  await assert.rejects(
    async () => validateSubdomainLabel("ab"),
    (err: unknown) =>
      err instanceof AccountError && err.status === 422 &&
      err.code === "invalid_subdomain",
  );
  await assert.rejects(
    async () => validateSubdomainLabel("-bad-label"),
    (err: unknown) =>
      err instanceof AccountError && err.status === 422 &&
      err.code === "invalid_subdomain",
  );
  await assert.rejects(
    async () => validateSubdomainLabel("play-staging"),
    (err: unknown) =>
      err instanceof AccountError && err.status === 422 &&
      err.code === "subdomain_reserved",
  );

  // First-come-first-served uniqueness across two accounts
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, { currency: "USD", rates: [] });
  const dedicated = new DedicatedRentalV1Service(store, {
    currency: "USD",
    dnsBaseDomain: "play-staging.xmcl.app",
  });
  assert.equal(dedicated.listOffers().dnsBaseDomain, "play-staging.xmcl.app");

  for (const acc of ["acc-a", "acc-b"]) {
    await billing.applyAdminOperation({
      operationId: `fund-${acc}`,
      action: "balance_adjust",
      accountId: acc,
      amountMinor: 2000,
      reason: "test",
    });
  }

  const svcA = await dedicated.createService({
    accountId: "acc-a",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    name: "A's SMP",
    subdomain: "My-SMP",
    idempotencyKey: "create-a",
  });
  assert.equal(svcA.subdomain, "my-smp");
  assert.equal(svcA.hostname, "my-smp.play-staging.xmcl.app");

  // Second account trying to claim the same subdomain fails with 409 subdomain_taken
  await assert.rejects(
    () =>
      dedicated.createService({
        accountId: "acc-b",
        offerId: "together-camp-tpe",
        offerVersion: 1,
        name: "B's SMP",
        subdomain: "my-smp",
        idempotencyKey: "create-b-dup",
      }),
    (err: unknown) =>
      err instanceof AccountError && err.status === 409 &&
      err.code === "subdomain_taken",
  );

  // Second account creates with a different subdomain, then tries to rename to acc-a's subdomain -> 409
  const svcB = await dedicated.createService({
    accountId: "acc-b",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    name: "B's SMP",
    subdomain: "other-smp",
    idempotencyKey: "create-b-ok",
  });
  await assert.rejects(
    () =>
      dedicated.updateServiceSubdomain({
        accountId: "acc-b",
        serviceId: svcB.serviceId,
        subdomain: "my-smp",
      }),
    (err: unknown) =>
      err instanceof AccountError && err.status === 409 &&
      err.code === "subdomain_taken",
  );

  // Same service updating to its own subdomain is an idempotent no-op
  const noop = await dedicated.updateServiceSubdomain({
    accountId: "acc-a",
    serviceId: svcA.serviceId,
    subdomain: "MY-SMP",
  });
  assert.equal(noop.service.subdomain, "my-smp");
  assert.equal(noop.previousHostname, "my-smp.play-staging.xmcl.app");
  assert.equal(noop.nextHostname, "my-smp.play-staging.xmcl.app");

  // Account A renames to a new subdomain, freeing "my-smp" for Account B
  const renamedA = await dedicated.updateServiceSubdomain({
    accountId: "acc-a",
    serviceId: svcA.serviceId,
    subdomain: "alpha-smp",
  });
  assert.equal(renamedA.previousHostname, "my-smp.play-staging.xmcl.app");
  assert.equal(renamedA.nextHostname, "alpha-smp.play-staging.xmcl.app");
  assert.equal(renamedA.service.hostname, "alpha-smp.play-staging.xmcl.app");

  const claimedB = await dedicated.updateServiceSubdomain({
    accountId: "acc-b",
    serviceId: svcB.serviceId,
    subdomain: "my-smp",
  });
  assert.equal(claimedB.service.hostname, "my-smp.play-staging.xmcl.app");

  // getService / listServices hydrate hostname even if saved without dnsBaseDomain initially
  const listed = await dedicated.listServices("acc-b");
  assert.equal(listed.services[0].hostname, "my-smp.play-staging.xmcl.app");
});

Deno.test("resolveDedicatedV1RegionAvailability defaults all 5 launch regions to available and respects enabled: false", async () => {
  const resolvedDefault = resolveDedicatedV1RegionAvailability(
    DEFAULT_DEDICATED_V1_OFFERS,
    {},
  );
  const regions = new Set(resolvedDefault.map((o) => o.regionCode));
  assert.deepEqual(
    [...regions].sort(),
    [
      "br-saopaulo-1",
      "cn-taiwan-2",
      "ger-frankfurt-1",
      "sgp-singapore-1",
      "us-siliconvalley-2",
    ],
  );
  assert.equal(
    resolvedDefault.every((o) => o.availabilityStatus === "available"),
    true,
  );

  // Explicit enabled: false marks that region coming_soon and blocks service creation
  const resolvedWithDisabled = resolveDedicatedV1RegionAvailability(
    DEFAULT_DEDICATED_V1_OFFERS,
    {
      regionProfiles: {
        "ger-frankfurt-1": {
          enabled: false,
          imageResourceUUID: "img-fra",
          firewallUUID: "fw-fra",
        },
      },
    },
  );
  const fraOffers = resolvedWithDisabled.filter((o) =>
    o.regionCode === "ger-frankfurt-1"
  );
  assert.equal(fraOffers.length > 0, true);
  assert.equal(
    fraOffers.every((o) => o.availabilityStatus === "coming_soon"),
    true,
  );
  assert.equal(
    resolvedWithDisabled
      .filter((o) => o.regionCode !== "ger-frankfurt-1")
      .every((o) => o.availabilityStatus === "available"),
    true,
  );

  const store = new MemoryBillingStore();
  const billing = new BillingService(store, { currency: "USD", rates: [] });
  await billing.applyAdminOperation({
    operationId: "op-disabled-region-fund",
    action: "balance_adjust",
    accountId: "acc-disabled-region",
    amountMinor: 2000,
    reason: "test",
  });
  const dedicated = new DedicatedRentalV1Service(store, {
    offers: resolvedWithDisabled,
  });
  await assert.rejects(
    () =>
      dedicated.createService({
        accountId: "acc-disabled-region",
        offerId: fraOffers[0].offerId,
        offerVersion: 1,
        idempotencyKey: "create-disabled-fra",
      }),
    /dedicated_region_unavailable/,
  );
});

Deno.test("recommendDedicatedV1Region maps XMCL hotspot countries to nearest v1 region", () => {
  const cases: Array<[string | undefined, string]> = [
    ["CN", "cn-taiwan-2"],
    ["tw", "cn-taiwan-2"],
    ["JP", "cn-taiwan-2"],
    ["IN", "sgp-singapore-1"],
    ["SG", "sgp-singapore-1"],
    ["AU", "sgp-singapore-1"],
    ["DE", "ger-frankfurt-1"],
    ["RU", "ger-frankfurt-1"],
    ["GB", "ger-frankfurt-1"],
    ["TR", "ger-frankfurt-1"],
    ["US", "us-siliconvalley-2"],
    ["CA", "us-siliconvalley-2"],
    ["MX", "us-siliconvalley-2"],
    ["BR", "br-saopaulo-1"],
    ["AR", "br-saopaulo-1"],
    ["CL", "br-saopaulo-1"],
    ["XX", "cn-taiwan-2"],
    ["T1", "cn-taiwan-2"],
    [undefined, "cn-taiwan-2"],
  ];

  for (const [countryCode, expected] of cases) {
    assert.equal(
      recommendDedicatedV1Region({
        countryCode,
        offers: DEFAULT_DEDICATED_V1_OFFERS,
      }),
      expected,
      `expected ${String(countryCode)} -> ${expected}`,
    );
  }

  // If the matched region is marked coming_soon, fall back to an available region
  const withoutFra = resolveDedicatedV1RegionAvailability(
    DEFAULT_DEDICATED_V1_OFFERS,
    { regionProfiles: { "ger-frankfurt-1": { enabled: false } } },
  );
  assert.notEqual(
    recommendDedicatedV1Region({ countryCode: "DE", offers: withoutFra }),
    "ger-frankfurt-1",
  );
});

Deno.test("GET /v1/dedicated-rental/offers returns recommendedRegionCode from CF-IPCountry", async () => {
  const { dedicated } = setupService();
  const fakeResolve = () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId: "acc-geo",
            sessionId: "sess-geo",
            scopes: ["account:read"],
          }),
      },
    }) as unknown as ReturnType<
      typeof import("./accountRuntime.ts").getAccountRuntime
    >;
  const app = createDedicatedRentalV1Routes(dedicated, fakeResolve);

  const deRes = await app.request("/v1/dedicated-rental/offers", {
    headers: {
      Authorization: "Bearer tok-geo",
      "CF-IPCountry": "DE",
    },
  });
  assert.equal(deRes.status, 200);
  const deBody = await deRes.json() as {
    offers: unknown[];
    recommendedRegionCode: string;
    clientCountry?: string;
  };
  assert.equal(deBody.offers.length, DEFAULT_DEDICATED_V1_OFFERS.length);
  assert.equal(deBody.recommendedRegionCode, "ger-frankfurt-1");
  assert.equal(deBody.clientCountry, "DE");

  const xxRes = await app.request("/v1/dedicated-rental/offers", {
    headers: {
      Authorization: "Bearer tok-geo",
      "CF-IPCountry": "XX",
    },
  });
  assert.equal(xxRes.status, 200);
  const xxBody = await xxRes.json() as {
    recommendedRegionCode: string;
    clientCountry?: string;
  };
  assert.equal(xxBody.recommendedRegionCode, "cn-taiwan-2");
  assert.equal(xxBody.clientCountry, undefined);
});

Deno.test("Dedicated V1 diagnostics: agent failed/diagnostics routes, post-release persistence, ownership & sanitization", async () => {
  const { billing, dedicated, store } = setupService();

  await billing.applyAdminOperation({
    operationId: "op-fund-diag",
    action: "balance_adjust",
    accountId: "acc-owner",
    amountMinor: 2000,
    reason: "diagnostics test credit",
  });

  const svc = await dedicated.createService({
    accountId: "acc-owner",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "Diag SMP",
    idempotencyKey: "sub-diag-1",
  });

  const started = await dedicated.startService({
    accountId: "acc-owner",
    serviceId: svc.serviceId,
    idempotencyKey: "start-diag-1",
  });

  // Assign an agentToken to the active allocation
  const agentToken = "agent-tok-diag-1";
  await store.transaction((state) => {
    const alloc = state.dedicatedV1Allocations.get(
      started.allocationId,
    )!;
    alloc.agentToken = agentToken;
    alloc.stage = "ready";
  });

  const fakeResolve = () =>
    Promise.resolve({
      sessions: {
        verify: (token: string) => {
          if (token === "tok-owner") {
            return Promise.resolve({
              accountId: "acc-owner",
              sessionId: "sess-owner",
              scopes: ["account:read"],
            });
          }
          if (token === "tok-other") {
            return Promise.resolve({
              accountId: "acc-other",
              sessionId: "sess-other",
              scopes: ["account:read"],
            });
          }
          return Promise.resolve(null);
        },
      },
    }) as unknown as ReturnType<
      typeof import("./accountRuntime.ts").getAccountRuntime
    >;

  const app = createDedicatedRentalV1Routes(dedicated, fakeResolve);

  // 1. POST /internal/dedicated-v1/diagnostics with oversized/unsafe fields -> sanitized & bounded
  const hugeContent = "X".repeat(30 * 1024);
  const diagRes = await app.request("/internal/dedicated-v1/diagnostics", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agentToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      allocationId: started.allocationId,
      reason: "process_exited",
      error: "signal: killed",
      consoleLines: ["line-1", "java.lang.OutOfMemoryError: Java heap space"],
      diagnostics: {
        capturedAt: "2026-12-10T10:05:00.000Z",
        exitCode: 137,
        signal: "killed",
        oomKilled: true,
        latestLogTail: Array.from({ length: 250 }, (_, i) => `log-${i}`),
        debugLogTail: ["dbg-1"],
        mods: ["alpha.jar", "../evil.jar", "beta.jar"],
        crashReports: [
          { name: "../bad.txt", content: "ignored" },
          { name: "crash-1.txt", sizeBytes: 30720, content: hugeContent },
          { name: "crash-2.txt", content: "c2" },
          { name: "crash-3.txt", content: "c3" },
          { name: "crash-4.txt", content: "c4" },
          { name: "crash-5.txt", content: "c5" },
          { name: "crash-6.txt", content: "c6" },
        ],
        hsErrLog: {
          name: "hs_err_pid42.log",
          sizeBytes: 20000,
          content: "H".repeat(20 * 1024),
        },
      },
    }),
  });
  assert.equal(diagRes.status, 200);

  // 2. GET /v1/dedicated-rental/services/:serviceId/diagnostics during active allocation
  const activeGet = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/diagnostics`,
    { headers: { Authorization: "Bearer tok-owner" } },
  );
  assert.equal(activeGet.status, 200);
  const activeBody = await activeGet.json() as {
    diagnostics: {
      allocationId: string;
      reason?: string;
      lastError?: string;
      exitCode?: number;
      signal?: string;
      oomKilled?: boolean;
      consoleTail: string[];
      latestLogTail?: string[];
      debugLogTail?: string[];
      mods?: string[];
      crashReports: Array<{
        name: string;
        content: string;
        truncated?: boolean;
      }>;
      hsErrLog?: { name: string; content: string; truncated?: boolean };
    };
  };
  assert.equal(
    activeBody.diagnostics.allocationId,
    started.allocationId,
  );
  assert.equal(activeBody.diagnostics.reason, "process_exited");
  assert.equal(activeBody.diagnostics.lastError, "signal: killed");
  assert.equal(activeBody.diagnostics.exitCode, 137);
  assert.equal(activeBody.diagnostics.signal, "killed");
  assert.equal(activeBody.diagnostics.oomKilled, true);
  assert.equal(activeBody.diagnostics.latestLogTail?.length, 200);
  assert.equal(activeBody.diagnostics.latestLogTail?.[0], "log-50");
  assert.deepEqual(activeBody.diagnostics.mods, ["alpha.jar", "beta.jar"]);
  assert.equal(activeBody.diagnostics.crashReports.length, 5);
  assert.equal(activeBody.diagnostics.crashReports[0].name, "crash-1.txt");
  assert.equal(activeBody.diagnostics.crashReports[0].truncated, true);
  assert.equal(
    activeBody.diagnostics.crashReports[0].content.length,
    24 * 1024,
  );
  assert.equal(activeBody.diagnostics.hsErrLog?.name, "hs_err_pid42.log");
  assert.equal(activeBody.diagnostics.hsErrLog?.truncated, true);
  assert.equal(activeBody.diagnostics.hsErrLog?.content.length, 16 * 1024);

  // 3. Ownership enforcement: other account gets 404
  const otherGet = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/diagnostics`,
    { headers: { Authorization: "Bearer tok-other" } },
  );
  assert.equal(otherGet.status, 404);

  // 4. POST /internal/dedicated-v1/failed also persists diagnostics
  const failRes = await app.request("/internal/dedicated-v1/failed", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agentToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      error: "minecraft exited before ready",
      consoleLines: ["fatal crash"],
      diagnostics: {
        exitCode: 1,
        crashReports: [{ name: "crash-startup.txt", content: "startup boom" }],
      },
    }),
  });
  assert.equal(failRes.status, 200);

  // 5. Release allocation (clears service.activeAllocationId) and verify diagnostics remain readable
  await dedicated.finalizeAllocation({
    allocationId: started.allocationId,
    reachedReadiness: false,
    actualSeconds: 0,
    terminalStage: "failed",
  });
  const afterRelease = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/diagnostics`,
    { headers: { Authorization: "Bearer tok-owner" } },
  );
  assert.equal(afterRelease.status, 200);
  const afterBody = await afterRelease.json() as {
    diagnostics: {
      allocationId: string;
      stage?: string;
      lastError?: string;
      exitCode?: number;
      crashReports: Array<{ name: string; content: string }>;
    };
  };
  assert.equal(
    afterBody.diagnostics.allocationId,
    started.allocationId,
  );
  assert.equal(afterBody.diagnostics.stage, "failed");
  assert.equal(afterBody.diagnostics.lastError, "minecraft exited before ready");
  assert.equal(afterBody.diagnostics.exitCode, 1);
  assert.equal(afterBody.diagnostics.crashReports[0]?.name, "crash-startup.txt");
});

Deno.test("Dedicated configured catalog skips Mongo after auth; services still open it", async () => {
  const previous = Deno.env.get("MOT_V1_ENABLED");
  let opens = 0;
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("getDb", () => {
      opens++;
      return Promise.reject(new AccountError(503, "database_unavailable"));
    });
    await next();
    assert.equal(c.var.dedicatedRentalV1, undefined);
  });
  const resolve = () =>
    Promise.resolve({
      sessions: {
        verify: () => Promise.resolve({ scopes: ["account:read"] }),
      },
    }) as unknown as ReturnType<typeof import("./accountRuntime.ts").getAccountRuntime>;
  app.route("/", createDedicatedRentalV1Routes(undefined, resolve));
  const headers = { authorization: "Bearer fixture", "CF-IPCountry": "DE" };
  const path = "/v1/dedicated-rental/offers";
  try {
    Deno.env.set("MOT_V1_ENABLED", "false");
    assert.equal((await app.request(path, { headers })).status, 404);
    Deno.env.set("MOT_V1_ENABLED", "true");
    assert.equal((await app.request(path)).status, 401);
    const response = await app.request(path, { headers }, {
      MOT_V1_DNS_BASE_DOMAIN: "offers.example.test",
    });
    assert.equal(response.status, 200);
    const catalog = await response.json();
    assert.equal(catalog.dnsBaseDomain, "offers.example.test");
    assert.equal(catalog.recommendedRegionCode, "ger-frankfurt-1");
    assert.equal(catalog.offers.length, DEFAULT_DEDICATED_V1_OFFERS.length);
    assert.equal(opens, 0);
    const services = await app.request("/v1/dedicated-rental/services", { headers });
    assert.equal(services.status, 503);
    assert.equal(opens, 1);
  } finally {
    if (previous === undefined) Deno.env.delete("MOT_V1_ENABLED");
    else Deno.env.set("MOT_V1_ENABLED", previous);
  }
});
