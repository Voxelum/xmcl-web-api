import type { Hono } from "hono";
import { createApp, type CreateAppOptions } from "./app.ts";
import type { AppConfig } from "./config.ts";
import type { AppEnv } from "./types.ts";

function hasWaffoSettings(config: AppConfig | undefined) {
  return !!config?.WAFFO_MERCHANT_ID && !!config.WAFFO_PRIVATE_KEY &&
    !!config.WAFFO_STORE_ID &&
    (config.WAFFO_ENVIRONMENT === "test" ||
      config.WAFFO_ENVIRONMENT === "prod");
}

export function productionAppOptions(
  config?: AppConfig,
): CreateAppOptions {
  return {
    billingRoutes: true,
    xmclPlusRoutes: true,
    dedicatedRentalV1Routes: config?.MOT_V1_ENABLED === "true",
    paymentRoutes: hasWaffoSettings(config),
  };
}

/**
 * Builds production entry points without test doubles. Account/session routes
 * remain available through their Mongo-backed runtime. Public payment routes use
 * the durable Mongo ledger. Waffo routes are mounted only with complete
 * provider settings.
 */
export function createProductionApp(
  register?: (app: Hono<AppEnv>) => void,
  config?: AppConfig,
  _bindings?: Record<string, unknown>,
  routeOptions?: Partial<CreateAppOptions>,
) {
  return createApp((app) => {
    register?.(app);
  }, { ...productionAppOptions(config), ...routeOptions });
}
