import assert from "node:assert/strict";
import {
  AllowanceMeter,
  computeDeepSeekOverageMinor,
  weightedAiUnits,
} from "./allowanceMetering.ts";
import { DEFAULT_DEDICATED_V1_OFFERS } from "./dedicatedRentalV1.ts";
import { MemoryBillingStore } from "./ledger.ts";
import {
  DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
  DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD,
  resolveDedicatedAiEscalationsPerPeriod,
  resolvePlusAiEscalationsPerPeriod,
  XMCL_PLUS_OFFER,
  XmclPlusService,
} from "./xmclPlus.ts";

const now = new Date("2026-08-12T00:00:00.000Z");

async function sharedHostingFixture() {
  const store = new MemoryBillingStore();
  await store.transaction((state) => {
    state.sharedHostingSubscriptions.set("sh_1", {
      subscriptionId: "sh_1",
      accountId: "account",
      status: "active",
      currentPeriodStartedAt: "2026-08-01T00:00:00.000Z",
      currentPeriodEndsAt: "2026-09-01T00:00:00.000Z",
    });
  });
  return {
    store,
    meter: new AllowanceMeter(store, () => now),
    plus: new XmclPlusService(store, { now: () => now }),
  };
}

async function escalationFixture(options?: {
  plan?: "plus" | "dedicated";
  freeEscalations?: number;
  balanceMinor?: number;
  maxTurns?: number;
}) {
  const plan = options?.plan ?? "dedicated";
  const freeEscalations = options?.freeEscalations ?? 10;
  const store = new MemoryBillingStore();
  await store.transaction((state) => {
    if (plan === "plus") {
      state.plusSubscriptions.set("plus_1", {
        subscriptionId: "plus_1",
        accountId: "account",
        status: "active",
        currentPeriodStartedAt: "2026-08-01T00:00:00.000Z",
        currentPeriodEndsAt: "2026-09-01T00:00:00.000Z",
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      });
    } else {
      state.dedicatedV1Services.set("d1svc_1", {
        serviceId: "d1svc_1",
        accountId: "account",
        name: "Together Camp",
        offer: DEFAULT_DEDICATED_V1_OFFERS[0],
        status: "active",
        generation: 1,
        currentPeriodStartedAt: "2026-08-01T00:00:00.000Z",
        currentPeriodEndsAt: "2026-09-01T00:00:00.000Z",
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      });
    }
    if (options?.balanceMinor !== undefined) {
      state.balances.set("account", {
        availableMinor: options.balanceMinor,
        reservedMinor: 0,
      });
    }
  });
  return {
    store,
    meter: new AllowanceMeter(store, {
      now: () => now,
      dedicatedAiEscalationsPerPeriod: freeEscalations,
      plusAiEscalationsPerPeriod: freeEscalations,
      escalationMaxTurns: options?.maxTurns,
    }),
    plus: new XmclPlusService(store, {
      now: () => now,
      dedicatedAiEscalationsPerPeriod: freeEscalations,
      plusAiEscalationsPerPeriod: freeEscalations,
    }),
  };
}

Deno.test("weighted AI usage applies cache and output multipliers", () => {
  assert.equal(weightedAiUnits({
    promptTokens: 100,
    cachedPromptTokens: 40,
    completionTokens: 20,
  }), 144);
});

Deno.test("resolveDedicatedAiEscalationsPerPeriod and resolvePlusAiEscalationsPerPeriod parse safely", () => {
  assert.equal(
    resolveDedicatedAiEscalationsPerPeriod(undefined),
    DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
  );
  assert.equal(
    resolveDedicatedAiEscalationsPerPeriod({
      AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD: "15",
    }),
    15,
  );
  assert.equal(
    resolveDedicatedAiEscalationsPerPeriod({
      AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD: "0",
    }),
    0,
  );
  assert.equal(
    resolveDedicatedAiEscalationsPerPeriod({
      AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD: "invalid",
    }),
    DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
  );
  assert.equal(
    resolvePlusAiEscalationsPerPeriod(undefined),
    DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD,
  );
  assert.equal(
    resolvePlusAiEscalationsPerPeriod({
      AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD: "12",
    }),
    12,
  );
  assert.equal(
    resolvePlusAiEscalationsPerPeriod({
      AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD: "12",
      AI_PLUS_FREE_ESCALATIONS_PER_PERIOD: "20",
    }),
    20,
  );
});

Deno.test("legacy shared_hosting AI allowance reservations are atomic, settled, and idempotent", async () => {
  const { meter, plus } = await sharedHostingFixture();
  assert.equal(await meter.reserveAi("account", "auth_1", 199_900), true);
  assert.equal(await meter.reserveAi("account", "auth_2", 101), false);

  const usage = {
    promptTokens: 100,
    cachedPromptTokens: 40,
    completionTokens: 20,
  };
  const first = await meter.settleAi("auth_1", "usage_1", usage);
  const replay = await meter.settleAi("auth_1", "usage_1", usage);
  assert.deepEqual(replay, first);

  const allowances = await plus.allowances("account");
  assert.equal(allowances.aiUnits.included, XMCL_PLUS_OFFER.serverAiUnitsPerPeriod);
  assert.equal(allowances.aiUnits.consumed, 144);
  assert.equal(
    allowances.aiUnits.remaining,
    XMCL_PLUS_OFFER.serverAiUnitsPerPeriod - 144,
  );
  assert.equal(allowances.aiUnits.meteringStatus, "active");
});

Deno.test("expired subscriptions cannot reserve AI allowance or escalations", async () => {
  const { store } = await escalationFixture({ plan: "plus" });
  const meter = new AllowanceMeter(
    store,
    () => new Date("2026-09-01T00:00:00.000Z"),
  );
  assert.equal(await meter.reserveAi("account", "auth_expired", 1), false);
  const esc = await meter.reserveEscalationOrPayg(
    "account",
    "auth_expired_esc",
    "esc-1",
    1_000,
  );
  assert.deepEqual(esc, { ok: false, reason: "no_escalation_entitlement" });
});

Deno.test("multi-turn escalation consumes only 1 free escalation and rolls over to DeepSeek PAYG after quota", async () => {
  for (const plan of ["plus", "dedicated"] as const) {
    const { store, meter, plus } = await escalationFixture({
      plan,
      freeEscalations: 2,
      balanceMinor: 50,
    });

    // Turn 1 of esc-1 consumes 1 escalation
    const t1 = await meter.reserveEscalationOrPayg(
      "account",
      "auth_1",
      "esc-1",
      10_000,
    );
    assert.equal(t1.ok, true);
    if (t1.ok) assert.equal(t1.mode, "escalation_included");

    // Turn 2 & 3 of esc-1 are free continuations
    const t2 = await meter.reserveEscalationOrPayg(
      "account",
      "auth_2",
      "esc-1",
      10_000,
    );
    assert.equal(t2.ok, true);
    if (t2.ok) {
      assert.equal(t2.mode, "escalation_continuation");
      assert.equal(t2.turns, 2);
    }

    // esc-2 consumes 2nd (final) free escalation
    const esc2 = await meter.reserveEscalationOrPayg(
      "account",
      "auth_3",
      "esc-2",
      10_000,
    );
    assert.equal(esc2.ok, true);
    if (esc2.ok) assert.equal(esc2.mode, "escalation_included");

    const mid = await plus.allowances("account");
    assert.equal(mid.aiEscalations.included, 2);
    assert.equal(mid.aiEscalations.consumed, 2);
    assert.equal(mid.aiEscalations.remaining, 0);

    // esc-3 enters DeepSeek PAYG overage, reserves cash, and settles exact minor units
    const esc3 = await meter.reserveEscalationOrPayg(
      "account",
      "auth_4",
      "esc-3",
      100_000,
    );
    assert.equal(esc3.ok, true);
    if (esc3.ok) {
      assert.equal(esc3.mode, "payg");
      if (esc3.mode === "payg") assert.equal(esc3.reservedMinor, 5);
    }

    // Release on failure returns 100% of reservation
    await meter.releaseAiCash("auth_4");
    const afterRelease = await store.read((s) => s.balances.get("account"));
    assert.deepEqual(afterRelease, { availableMinor: 50, reservedMinor: 0 });

    // Retry esc-3 and settle actual usage (1000 prompt + 500 completion = 3000 units -> 1 cent minimum)
    const esc3Retry = await meter.reserveEscalationOrPayg(
      "account",
      "auth_5",
      "esc-3",
      100_000,
    );
    assert.equal(esc3Retry.ok, true);
    const usage = {
      promptTokens: 1_000,
      cachedPromptTokens: 0,
      completionTokens: 500,
    };
    const settled = await meter.settleAiCash("auth_5", "usage_cash_1", usage);
    assert.equal(settled.chargedMinor, computeDeepSeekOverageMinor(usage));
    assert.equal(settled.chargedMinor, 1);

    const afterSettle = await store.read((s) => ({
      balance: s.balances.get("account"),
      ledger: s.ledger.filter((e) => e.referenceId === "ai-overage:auth_5"),
    }));
    assert.deepEqual(afterSettle.balance, {
      availableMinor: 49,
      reservedMinor: 0,
    });
    assert.equal(afterSettle.ledger.length, 1);
    assert.equal(afterSettle.ledger[0].kind, "usage_charge");
    assert.equal(afterSettle.ledger[0].amount.amountMinor, 1);
  }
});

Deno.test("PAYG overage rejects with insufficient_balance when cash balance is 0", async () => {
  const { meter } = await escalationFixture({
    plan: "dedicated",
    freeEscalations: 0,
    balanceMinor: 0,
  });
  const res = await meter.reserveEscalationOrPayg(
    "account",
    "auth_broke",
    "esc-broke",
    10_000,
  );
  assert.deepEqual(res, { ok: false, reason: "insufficient_balance" });
});
