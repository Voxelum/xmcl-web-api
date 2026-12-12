import { Hono } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import { getBillingRuntime, getWaffoService } from "../billingRuntime.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";
import type { WaffoService } from "../waffo.ts";
import type { XmclPlusService } from "../xmclPlus.ts";
import { requireIdempotencyKey } from "./billing.ts";

function requireAccountWrite(scopes: string[]) {
  if (!scopes.includes("account:write")) {
    throw new AccountError(403, "insufficient_scope");
  }
}

export function createXmclPlusRoutes(
  plus?: XmclPlusService,
  resolve: AccountRuntimeResolver = getAccountRuntime,
  waffo?: WaffoService,
) {
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);
  app.use("/v1/xmcl-plus/*", xmclAuth(["account:read"], resolve));
  app.get("/v1/xmcl-plus/offer", async (c) => {
    const svc = await serviceFor(c, plus);
    const waffoSvc = await optionalWaffoFor(c, waffo);
    const waffoSubscriptionEnabled = waffoSvc
      ? await waffoSvc.isSubscriptionConfigured().catch(() => false)
      : false;
    return c.json(svc.offer({ waffoSubscriptionEnabled }));
  });
  app.get("/v1/xmcl-plus/status", async (c) =>
    c.json(
      await (await serviceFor(c, plus)).status(
        c.get("xmclPrincipal")!.accountId,
      ),
    ));
  app.get("/v1/xmcl-plus/allowances", async (c) =>
    c.json(
      await (await serviceFor(c, plus)).allowances(
        c.get("xmclPrincipal")!.accountId,
      ),
    ));
  app.post("/v1/xmcl-plus/subscribe", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    return c.json(
      await (await serviceFor(c, plus)).subscribe({
        accountId: principal.accountId,
        idempotencyKey: requireIdempotencyKey(c),
      }),
      201,
    );
  });
  app.post("/v1/xmcl-plus/cancel", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const idempotencyKey = requireIdempotencyKey(c);
    const svc = await serviceFor(c, plus);
    const current = await svc.status(principal.accountId);
    if (
      current &&
      current.status !== "cancelled" &&
      !current.cancelAtPeriodEnd &&
      current.billingSource === "waffo_subscription" &&
      current.providerOrderId
    ) {
      const waffoSvc = await optionalWaffoFor(c, waffo);
      if (waffoSvc) {
        await waffoSvc.cancelProviderSubscription(current.providerOrderId);
      }
    }
    return c.json(await svc.cancel(principal.accountId, idempotencyKey));
  });
  app.post("/v1/xmcl-plus/reactivate", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const idempotencyKey = requireIdempotencyKey(c);
    const svc = await serviceFor(c, plus);
    const current = await svc.status(principal.accountId);
    if (
      current &&
      current.status === "active" &&
      current.cancelAtPeriodEnd &&
      current.billingSource === "waffo_subscription" &&
      current.providerOrderId
    ) {
      const waffoSvc = await optionalWaffoFor(c, waffo);
      if (waffoSvc) {
        await waffoSvc.reactivateProviderSubscription({
          buyerIdentity: principal.accountId,
          providerOrderId: current.providerOrderId,
        });
      }
    }
    return c.json(await svc.reactivate(principal.accountId, idempotencyKey));
  });
  return app;
}

async function serviceFor(
  c: Parameters<typeof getBillingRuntime>[0],
  injected?: XmclPlusService,
) {
  const service = injected ?? c.var.xmclPlusService;
  if (service) return service;
  try {
    return (await getBillingRuntime(c)).plus;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(503, "xmcl_plus_unavailable");
  }
}

async function optionalWaffoFor(
  c: Parameters<typeof getWaffoService>[0],
  injected?: WaffoService,
): Promise<WaffoService | undefined> {
  const service = injected ?? c.var.waffoService;
  if (service) return service;
  try {
    return await getWaffoService(c);
  } catch {
    return undefined;
  }
}

export default createXmclPlusRoutes();
