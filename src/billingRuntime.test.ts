import assert from "node:assert/strict";
import type { Db } from "./db.ts";
import { createBillingRuntime } from "./billingRuntime.ts";

const db = {
  collection() {
    return {};
  },
} as unknown as Db;

const rate = JSON.stringify([{
  rateVersion: 1,
  resource: "server_time",
  unit: "second",
  amountMinorPerUnit: 1,
  effectiveAt: "2026-07-24T00:00:00.000Z",
}]);

Deno.test("billing runtime defaults its settlement currency to USD", () => {
  const runtime = createBillingRuntime(db, { BILLING_RATES_JSON: rate });
  assert.equal(runtime.billing.settlementCurrency, "USD");
});

Deno.test("billing runtime accepts hour-priced server capacity", () => {
  const runtime = createBillingRuntime(db, {
    BILLING_RATES_JSON: JSON.stringify([{
      rateVersion: 2,
      resource: "server_time",
      unit: "hour",
      amountMinorPerUnit: 6,
      effectiveAt: "2026-07-24T00:00:00.000Z",
    }]),
  });

  assert.equal(
    runtime.billing.rate("server_time", "hour", 2).amountMinorPerUnit,
    6,
  );
});
