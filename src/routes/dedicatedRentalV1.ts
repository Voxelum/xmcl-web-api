import { type Context, Hono } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError, jsonBody } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import { getConfig } from "../config.ts";
import { DedicatedRentalV1Service } from "../dedicatedRentalV1.ts";
import { MongoBillingStore } from "../ledger.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";
import { requireIdempotencyKey } from "./billing.ts";

function requireAccountWrite(scopes: string[]) {
  if (!scopes.includes("account:write")) {
    throw new AccountError(403, "insufficient_scope");
  }
}

export function isMotV1Enabled(
  config: { MOT_V1_ENABLED?: string } | undefined,
): boolean {
  return config?.MOT_V1_ENABLED === "true";
}

export function createDedicatedRentalV1Routes(
  injected?: DedicatedRentalV1Service,
  resolve: AccountRuntimeResolver = getAccountRuntime,
) {
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);

  app.use("/v1/dedicated-rental/*", async (c, next) => {
    if (!injected && !c.var.dedicatedRentalV1 && !isMotV1Enabled(getConfig(c))) {
      throw new AccountError(404, "not_found");
    }
    await next();
  });

  app.use("/v1/dedicated-rental/*", xmclAuth(["account:read"], resolve));

  app.get("/v1/dedicated-rental/offers", async (c) => {
    const svc = await serviceFor(c, injected);
    return c.json(svc.listOffers());
  });

  app.get("/v1/dedicated-rental/services", async (c) => {
    const svc = await serviceFor(c, injected);
    return c.json(await svc.listServices(c.get("xmclPrincipal")!.accountId));
  });

  app.post("/v1/dedicated-rental/services", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (
      typeof body.offerId !== "string" ||
      typeof body.offerVersion !== "number" ||
      (body.name !== undefined && typeof body.name !== "string")
    ) {
      throw new AccountError(422, "dedicated_invalid_purchase");
    }
    const svc = await serviceFor(c, injected);
    const created = await svc.createService({
      accountId: principal.accountId,
      offerId: body.offerId,
      offerVersion: body.offerVersion,
      name: body.name,
      idempotencyKey: requireIdempotencyKey(c),
    });
    return c.json(created, 201);
  });

  app.get("/v1/dedicated-rental/services/:serviceId", async (c) => {
    const svc = await serviceFor(c, injected);
    return c.json(
      await svc.getService(
        c.get("xmclPrincipal")!.accountId,
        c.req.param("serviceId"),
      ),
    );
  });

  app.post("/v1/dedicated-rental/services/:serviceId/start", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const allocation = await svc.startService({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      idempotencyKey: requireIdempotencyKey(c),
    });
    return c.json(allocation, 202);
  });

  app.post("/v1/dedicated-rental/services/:serviceId/stop", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const allocation = await svc.stopService({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      idempotencyKey: requireIdempotencyKey(c),
    });
    return c.json(allocation, 202);
  });

  return app;
}

async function serviceFor(
  c: Context<AppEnv>,
  injected?: DedicatedRentalV1Service,
): Promise<DedicatedRentalV1Service> {
  const existing = injected ?? c.var.dedicatedRentalV1;
  if (existing) return existing;
  const config = getConfig(c);
  if (!isMotV1Enabled(config)) {
    throw new AccountError(404, "not_found");
  }
  const db = await c.get("getDb")();
  const service = new DedicatedRentalV1Service(new MongoBillingStore(db), {
    currency: config.BILLING_CURRENCY ?? "USD",
  });
  c.set("dedicatedRentalV1", service);
  return service;
}

export default createDedicatedRentalV1Routes();
