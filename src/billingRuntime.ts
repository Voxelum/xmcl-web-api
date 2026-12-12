import type { Context } from "hono";
import { getConfig } from "./config.ts";
import type { AppEnv } from "./types.ts";
import { AccountError } from "./account.ts";
import type { AppConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { BillingService } from "./billing.ts";
import { createDedicatedRentalRuntime } from "./dedicatedRuntime.ts";
import type { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import { type CashRate, MongoBillingStore } from "./ledger.ts";
import { WaffoSdkProvider, WaffoService } from "./waffo.ts";
import {
  resolveDedicatedAiEscalationsPerPeriod,
  resolvePlusAiEscalationsPerPeriod,
  XmclPlusService,
} from "./xmclPlus.ts";

export interface BillingRuntime {
  billing: BillingService;
  plus: XmclPlusService;
}

export interface BillingReconciliationResult {
  attempted: string[];
  finalized: string[];
  stillPending: string[];
  failed: string[];
}

export interface BillingReconciliationWork {
  reconcilePendingOrders(
    at: Date,
    limit?: number,
  ): Promise<BillingReconciliationResult>;
}

export function createBillingReconciliationWork(
  billing: BillingService,
  config: AppConfig,
  recoverPaymentDue?: (accountId: string, at: Date) => Promise<unknown>,
): BillingReconciliationWork | undefined {
  if (
    !config.WAFFO_MERCHANT_ID || !config.WAFFO_PRIVATE_KEY ||
    !config.WAFFO_STORE_ID ||
    (config.WAFFO_ENVIRONMENT !== "test" &&
      config.WAFFO_ENVIRONMENT !== "prod")
  ) {
    return undefined;
  }
  const waffo = createWaffoPaymentService(billing, config, recoverPaymentDue);
  return {
    reconcilePendingOrders: (at, limit) =>
      waffo.reconcilePendingOrders(at, limit),
  };
}

function parseRates(value: string | undefined): CashRate[] {
  if (!value) {
    throw new Error(
      "BILLING_RATES_JSON must be configured before billing is enabled",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("BILLING_RATES_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("BILLING_RATES_JSON must be a JSON array");
  }
  return parsed as CashRate[];
}

/**
 * Builds the durable cash/usage services from platform-owned configuration.
 * Payment-provider composition remains separate because provider callbacks
 * require their own credentials and signature verifier.
 */
export function createBillingRuntime(
  db: Db,
  config: Pick<
    AppConfig,
    | "BILLING_CURRENCY"
    | "BILLING_RATES_JSON"
    | "AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD"
    | "AI_PLUS_FREE_ESCALATIONS_PER_PERIOD"
  >,
): BillingRuntime {
  const rates = parseRates(config.BILLING_RATES_JSON);
  const store = new MongoBillingStore(db);
  const billing = new BillingService(store, {
    currency: config.BILLING_CURRENCY ?? "USD",
    rates,
  });
  return {
    billing,
    plus: new XmclPlusService(store, {
      currency: config.BILLING_CURRENCY ?? "USD",
      dedicatedAiEscalationsPerPeriod: resolveDedicatedAiEscalationsPerPeriod(
        config,
      ),
      plusAiEscalationsPerPeriod: resolvePlusAiEscalationsPerPeriod(config),
    }),
  };
}

export async function getBillingRuntime(
  c: Context<AppEnv>,
): Promise<BillingRuntime> {
  const existing = c.get("billingRuntime");
  if (existing) return existing;
  const runtime = createBillingRuntime(
    await c.get("getDb")(),
    getConfig(c),
  );
  c.set("billingRuntime", runtime);
  c.set("billingService", runtime.billing);
  c.set("xmclPlusService", runtime.plus);
  return runtime;
}

export async function getWaffoService(
  c: Context<AppEnv>,
): Promise<WaffoService> {
  const existing = c.get("waffoService");
  if (existing) return existing;
  const config = getConfig(c);
  const runtime = await getBillingRuntime(c);
  if (
    !config.WAFFO_MERCHANT_ID || !config.WAFFO_PRIVATE_KEY ||
    !config.WAFFO_STORE_ID ||
    (config.WAFFO_ENVIRONMENT !== "test" &&
      config.WAFFO_ENVIRONMENT !== "prod")
  ) {
    throw new AccountError(503, "waffo_unavailable");
  }
  let dedicated = c.get("dedicatedRentalV1");
  if (!dedicated && config.MOT_V1_ENABLED === "true") {
    const db = await c.get("getDb")();
    dedicated = createDedicatedRentalRuntime(db, config, {
      currency: config.BILLING_CURRENCY ?? "USD",
    }).service;
    c.set("dedicatedRentalV1", dedicated);
  }
  const service = createWaffoPaymentService(
    runtime.billing,
    config,
    async (accountId, at) => {
      await runtime.plus.recoverPaymentDue(accountId, at);
    },
    {
      plus: runtime.plus,
      dedicated,
    },
  );
  c.set("waffoService", service);
  return service;
}

export function createWaffoPaymentService(
  billing: BillingService,
  config: AppConfig,
  recoverPaymentDue?: (
    accountId: string,
    at: Date,
    specificServiceId?: string,
  ) => Promise<unknown>,
  extras?: {
    plus?: XmclPlusService;
    dedicated?: DedicatedRentalV1Service;
  },
) {
  if (
    !config.WAFFO_MERCHANT_ID || !config.WAFFO_PRIVATE_KEY ||
    !config.WAFFO_STORE_ID ||
    (config.WAFFO_ENVIRONMENT !== "test" &&
      config.WAFFO_ENVIRONMENT !== "prod")
  ) {
    throw new AccountError(503, "waffo_unavailable");
  }
  const options = {
    merchantId: config.WAFFO_MERCHANT_ID,
    privateKey: config.WAFFO_PRIVATE_KEY,
    storeId: config.WAFFO_STORE_ID,
    productId: config.WAFFO_PRODUCT_ID,
    plusSubscriptionProductId: config.WAFFO_PLUS_SUBSCRIPTION_PRODUCT_ID,
    environment: config.WAFFO_ENVIRONMENT,
    successUrl: config.WAFFO_SUCCESS_URL,
    apiBaseUrl: config.WAFFO_API_BASE_URL,
    webhookPublicKey: config.WAFFO_WEBHOOK_PUBLIC_KEY,
  };
  const provider = new WaffoSdkProvider(options);
  return new WaffoService(billing, provider, provider, {
    storeId: options.storeId,
    environment: options.environment,
    recoverPaymentDue,
    plus: extras?.plus,
    dedicated: extras?.dedicated,
  });
}
