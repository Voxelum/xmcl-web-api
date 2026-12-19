import { readStage } from "../readStage.ts";
import { type Context, Hono } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError } from "../accountHttp.ts";
import { getBillingRuntime } from "../billingRuntime.ts";
import type { BillingService } from "../billing.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";

export interface BillingRouteOptions {
  authenticated?: boolean;
  balance?: boolean;
  rates?: boolean;
  orders?: boolean;
  order?: boolean;
  ledger?: boolean;
  usage?: boolean;
}

export function createBillingRoutes(
  billing?: BillingService,
  resolve: AccountRuntimeResolver = getAccountRuntime,
  options: BillingRouteOptions = {},
) {
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);
  if (options.authenticated !== false) {
    for (
      const path of [
        "/v1/billing/balance",
        "/v1/billing/rates",
        "/v1/billing/orders",
        "/v1/billing/orders/:orderId",
        "/v1/billing/ledger",
        "/v1/billing/usage",
      ]
    ) {
      app.use(path, xmclAuth([], resolve));
    }
  }

  if (options.balance !== false) {
    app.get(
      "/v1/billing/balance",
      async (c) => {
        const svc = await readStage("balance", "runtime", () => billingFor(c, billing));
        return c.json(await readStage("balance", "read", () =>
          svc.balance(c.get("xmclPrincipal")!.accountId)
        ));
      },
    );
  }
  if (options.rates !== false) {
    app.get(
      "/v1/billing/rates",
      async (c) => c.json((await billingFor(c, billing)).listRates()),
    );
  }
  if (options.orders !== false) {
    app.get(
      "/v1/billing/orders",
      async (c) =>
        c.json(
          await (await billingFor(c, billing)).orders(
            c.get("xmclPrincipal")!.accountId,
          ),
        ),
    );
  }
  if (options.order !== false) {
    app.get(
      "/v1/billing/orders/:orderId",
      async (c) =>
        c.json(
          await (await billingFor(c, billing)).order(
            c.get("xmclPrincipal")!.accountId,
            c.req.param("orderId"),
          ),
        ),
    );
  }
  if (options.ledger !== false) {
    app.get(
      "/v1/billing/ledger",
      async (c) =>
        c.json({
          items: await (await billingFor(c, billing)).ledger(
            c.get("xmclPrincipal")!.accountId,
          ),
        }),
    );
  }
  if (options.usage !== false) {
    app.get(
      "/v1/billing/usage",
      async (c) =>
        c.json({
          items: await (await billingFor(c, billing)).usage(
            c.get("xmclPrincipal")!.accountId,
          ),
        }),
    );
  }
  return app;
}

async function billingFor(c: Context<AppEnv>, injected?: BillingService) {
  const service = injected ?? c.var.billingService;
  if (service) return service;
  try {
    return (await getBillingRuntime(c)).billing;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(503, "billing_unavailable");
  }
}

export function requireIdempotencyKey(
  c: { req: { header(name: string): string | undefined } },
) {
  const key = c.req.header("idempotency-key");
  if (!key || key.length > 255) {
    throw new AccountError(422, "idempotency_key_required");
  }
  return key;
}

export default createBillingRoutes();
