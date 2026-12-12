import assert from "node:assert/strict";
import { AllowanceMeter } from "./allowanceMetering.ts";
import { BillingService } from "./billing.ts";
import {
  DEFAULT_DEDICATED_V1_OFFERS,
  type DedicatedV1ServiceRecord,
} from "./dedicatedRentalV1.ts";
import { BillingEntitlementReader } from "./entitlements.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { XMCL_PLUS_OFFER, XmclPlusService } from "./xmclPlus.ts";

function fixture() {
  let now = new Date("2026-08-12T00:00:00.000Z");
  let sequence = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => now,
    createId: (prefix) => `${prefix}_${++sequence}`,
  });
  const plus = new XmclPlusService(store, {
    now: () => now,
    createId: (prefix) => `${prefix}_${++sequence}`,
  });
  const metering = new AllowanceMeter(store, () => now);
  const entitlements = new BillingEntitlementReader(store, () => now);
  return {
    store,
    billing,
    plus,
    metering,
    entitlements,
    setNow(value: string) {
      now = new Date(value);
    },
    credit: (accountId: string, amountMinor: number) =>
      billing.applyAdminOperation({
        operationId: `credit_${accountId}_${sequence++}`,
        action: "balance_adjust",
        accountId,
        amountMinor,
        reason: "test credit",
      }),
  };
}

Deno.test("Plus subscription charges once and exposes provider-neutral allowances", async () => {
  const f = fixture();
  await f.credit("account_1", 1_000);
  const created = await f.plus.subscribe({
    accountId: "account_1",
    idempotencyKey: "subscribe",
  });
  const replay = await f.plus.subscribe({
    accountId: "account_1",
    idempotencyKey: "subscribe",
  });
  assert.equal(replay.subscriptionId, created.subscriptionId);
  assert.equal(
    (await f.billing.balance("account_1")).available.amountMinor,
    701,
  );
  assert.equal(
    (await f.billing.ledger("account_1")).filter((entry) =>
      entry.kind === "plus_base_fee"
    ).length,
    1,
  );
  assert.deepEqual(await f.plus.allowances("account_1"), {
    sources: [{
      source: "plus",
      referenceId: created.subscriptionId,
      aiUnits: 0,
      aiEscalations: 10,
      turnEgressBytes: 20_000_000_000,
      periodStartedAt: created.currentPeriodStartedAt,
      periodEndsAt: created.currentPeriodEndsAt,
    }],
    aiUnits: {
      included: 0,
      consumed: 0,
      remaining: 0,
      meteringStatus: "active",
    },
    aiEscalations: {
      included: 10,
      consumed: 0,
      remaining: 10,
      perServicePerPeriod: 10,
      perPlusPerPeriod: 10,
      meteringStatus: "active",
    },
    turnEgressBytes: {
      included: 20_000_000_000,
      consumed: 0,
      remaining: 20_000_000_000,
      meteringStatus: "not_configured",
    },
  });
});

Deno.test("active shared hosting adds AI units but never TURN", async () => {
  const f = fixture();
  await f.credit("account_1", 2_000);
  await f.plus.subscribe({
    accountId: "account_1",
    idempotencyKey: "plus",
  });
  await f.store.transaction((state) => {
    state.sharedHostingSubscriptions.set("legacy_sh_1", {
      subscriptionId: "legacy_sh_1",
      accountId: "account_1",
      status: "active",
      currentPeriodStartedAt: "2026-08-12T00:00:00.000Z",
      currentPeriodEndsAt: "2026-09-12T00:00:00.000Z",
    });
  });
  const allowances = await f.plus.allowances("account_1");
  assert.equal(allowances.sources.length, 2);
  assert.equal(
    allowances.aiUnits.included,
    XMCL_PLUS_OFFER.aiUnitsPerPeriod +
      XMCL_PLUS_OFFER.serverAiUnitsPerPeriod,
  );
  assert.equal(
    allowances.turnEgressBytes.included,
    XMCL_PLUS_OFFER.turnEgressBytesPerPeriod,
  );
  assert.equal(
    allowances.sources.find((source) => source.source === "shared_hosting")
      ?.turnEgressBytes,
    0,
  );
});

Deno.test("active Dedicated v1 service grants AI allowance (source=dedicated_rental) without Together Home and supports consumption", async () => {
  const f = fixture();
  await f.store.transaction((state) => {
    const rec: DedicatedV1ServiceRecord = {
      serviceId: "d1svc_1",
      accountId: "account_dedicated",
      name: "Together Camp",
      offer: DEFAULT_DEDICATED_V1_OFFERS[0],
      status: "active",
      generation: 1,
      currentPeriodStartedAt: "2026-08-12T00:00:00.000Z",
      currentPeriodEndsAt: "2026-09-12T00:00:00.000Z",
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    };
    state.dedicatedV1Services.set("d1svc_1", rec);
  });
  const entitlements = await f.entitlements.read("account_dedicated");
  assert.deepEqual(entitlements, { ai: true, turn: false });

  const allowances = await f.plus.allowances("account_dedicated");
  assert.equal(allowances.sources.length, 1);
  assert.equal(allowances.sources[0].source, "dedicated_rental");
  assert.equal(allowances.sources[0].referenceId, "d1svc_1");
  assert.equal(allowances.aiUnits.included, 0);
  assert.equal(allowances.aiEscalations.included, 10);
  assert.equal(allowances.turnEgressBytes.included, 0);

  const reserved = await f.metering.reserveEscalationOrPayg(
    "account_dedicated",
    "auth_dedicated_1",
    "esc_dedicated_1",
    1_000,
  );
  assert.equal(reserved.ok, true);
  if (reserved.ok) assert.equal(reserved.mode, "escalation_included");
  const after = await f.plus.allowances("account_dedicated");
  assert.equal(after.aiEscalations.consumed, 1);
  assert.equal(after.aiEscalations.remaining, 9);
});

Deno.test("Plus cancellation and insufficient renewal preserve monthly billing state", async () => {
  const f = fixture();
  await f.credit("account_cancel", 299);
  await f.credit("account_due", 299);
  await f.plus.subscribe({
    accountId: "account_cancel",
    idempotencyKey: "cancel-subscribe",
  });
  await f.plus.subscribe({
    accountId: "account_due",
    idempotencyKey: "due-subscribe",
  });
  await f.plus.cancel("account_cancel", "cancel");
  f.setNow("2026-09-12T00:00:00.000Z");
  assert.deepEqual(await f.plus.renewDue(), {
    renewed: [],
    paymentDue: [(await f.plus.status("account_due"))!.subscriptionId],
    cancelled: [(await f.plus.status("account_cancel"))!.subscriptionId],
  });
  assert.equal((await f.plus.status("account_cancel"))?.status, "cancelled");
  assert.equal((await f.plus.status("account_due"))?.status, "payment_due");
  assert.equal((await f.plus.allowances("account_due")).aiUnits.included, 0);
  await f.credit("account_due", 299);
  assert.equal((await f.plus.recoverPaymentDue("account_due")).length, 1);
  const recovered = await f.plus.status("account_due");
  assert.equal(recovered?.status, "active");
  assert.equal(recovered?.currentPeriodStartedAt, "2026-09-12T00:00:00.000Z");
  assert.equal(recovered?.currentPeriodEndsAt, "2026-10-12T00:00:00.000Z");
});
