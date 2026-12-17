import { lodge } from "../lodgeEvents.ts";
import { type Context, Hono } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError, jsonBody } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import { getWaffoService } from "../billingRuntime.ts";
import { getConfig } from "../config.ts";
import { createDedicatedRentalRuntime } from "../dedicatedRuntime.ts";
import type { DedicatedRentalV1Service } from "../dedicatedRentalV1.ts";
import {
  decodePaymentWebhookBody,
  PaymentWebhookBodyTooLargeError,
  readPaymentWebhookRawBody,
} from "../paymentWebhook.ts";
import type { WaffoService } from "../waffo.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";
import type { XmclPlusPassMonths } from "../xmclPlus.ts";
import { requireIdempotencyKey } from "./billing.ts";

function requireAccountWrite(scopes: string[]) {
  if (!scopes.includes("account:write")) {
    throw new AccountError(403, "insufficient_scope");
  }
}

export function createWaffoRoutes(
  waffo?: WaffoService,
  resolve: AccountRuntimeResolver = getAccountRuntime,
  options: {
    authenticated?: boolean;
    webhook?: boolean;
    dedicated?: DedicatedRentalV1Service;
  } = {},
) {
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);
  if (options.authenticated !== false) {
    app.use("/v1/billing/waffo/*", xmclAuth([], resolve));
  }
  app.post("/v1/billing/waffo/orders", async (c) => {
    const body = await jsonBody(c);
    return c.json(
      await (await waffoFor(c, waffo)).createOrder({
        accountId: c.get("xmclPrincipal")!.accountId,
        idempotencyKey: requireIdempotencyKey(c),
        amountMinor: body.amountMinor as number,
        language: typeof body.language === "string" ? body.language : undefined,
        successUrl: typeof body.successUrl === "string"
          ? body.successUrl
          : undefined,
      }),
      201,
    );
  });

  app.post("/v1/billing/waffo/together-home/checkout", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (body.mode !== "subscription" && body.mode !== "pass") {
      throw new AccountError(422, "invalid_checkout_mode");
    }
    return c.json(
      await (await waffoFor(c, waffo)).createTogetherHomeCheckout({
        accountId: principal.accountId,
        idempotencyKey: requireIdempotencyKey(c),
        mode: body.mode,
        months: body.months as XmclPlusPassMonths | undefined,
        language: typeof body.language === "string" ? body.language : undefined,
        successUrl: typeof body.successUrl === "string"
          ? body.successUrl
          : undefined,
      }),
      201,
    );
  });

  app.post("/v1/billing/waffo/dedicated/starter-pack", async (c) => {
    let validationReason: string | undefined;
    try {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const body = await jsonBody(c);
      const offerVersion = typeof body.offerVersion === "number"
        ? body.offerVersion
        : typeof body.offerVersion === "string" &&
            /^[0-9]+$/.test(body.offerVersion.trim())
        ? Number(body.offerVersion.trim())
        : NaN;
      if (
        typeof body.offerId !== "string" ||
        !Number.isSafeInteger(offerVersion) ||
        offerVersion <= 0 ||
        (body.name !== undefined && typeof body.name !== "string") ||
        (body.subdomain !== undefined && typeof body.subdomain !== "string")
      ) {
        validationReason = typeof body.offerId !== "string" ? "invalid_offer_id" :
          !Number.isSafeInteger(offerVersion) || offerVersion <= 0 ? "invalid_offer_version" : "dedicated_invalid_purchase";
        throw new AccountError(422, "dedicated_invalid_purchase");
      }
      return c.json(
        await (await waffoFor(c, waffo)).createDedicatedStarterPackCheckout({
          accountId: principal.accountId,
          idempotencyKey: requireIdempotencyKey(c),
          offerId: body.offerId,
          offerVersion,
          name: body.name,
          subdomain: body.subdomain,
          runtimeTopUpMinor: body.runtimeTopUpMinor as number | undefined,
          language: typeof body.language === "string" ? body.language : undefined,
          successUrl: typeof body.successUrl === "string"
            ? body.successUrl
            : undefined,
        }),
        201,
      );
    } catch (error) {
      // Provider session failures are translated to 503 and recorded by the SDK.
      if (error instanceof AccountError && error.status < 500) {
        lodge("starter_rejected", { reason: validationReason ?? error.code });
      }
      throw error;
    }
  });

  // Public (unauthenticated) Friend AA endpoints
  app.get("/v1/public/dedicated-funding/:shareCode", async (c) => {
    const svc = await dedicatedFor(c, options.dedicated);
    return c.json(
      await svc.getPublicFundingPreview(c.req.param("shareCode")),
    );
  });

  app.post("/v1/public/dedicated-funding/:shareCode/orders", async (c) => {
    const body = await jsonBody(c);
    return c.json(
      await (await waffoFor(c, waffo)).createPublicDedicatedFundingOrder({
        shareCode: c.req.param("shareCode"),
        idempotencyKey: requireIdempotencyKey(c),
        amountMinor: body.amountMinor as number,
        contributorLabel: typeof body.contributorLabel === "string"
          ? body.contributorLabel
          : undefined,
        language: typeof body.language === "string" ? body.language : undefined,
        successUrl: typeof body.successUrl === "string"
          ? body.successUrl
          : undefined,
      }),
      201,
    );
  });

  app.get(
    "/v1/public/dedicated-funding/:shareCode/orders/:orderId",
    async (c) => {
      return c.json(
        await (await waffoFor(c, waffo)).getPublicDedicatedFundingOrderStatus(
          c.req.param("shareCode"),
          c.req.param("orderId"),
        ),
      );
    },
  );

  if (options.webhook !== false) {
    app.post("/v1/webhooks/waffo", async (c) => {
      let raw: Uint8Array;
      try {
        raw = await readPaymentWebhookRawBody(c.req.raw);
      } catch (error) {
        if (error instanceof PaymentWebhookBodyTooLargeError) {
          return c.json({ error: "payload_too_large" }, 413);
        }
        throw new AccountError(422, "invalid_webhook_payload");
      }
      let rawBody: string;
      try {
        rawBody = decodePaymentWebhookBody(raw);
      } catch {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      const requestHeaders = Object.fromEntries(
        [...c.req.raw.headers.entries()].map(([key, value]) => [
          key.toLowerCase(),
          value,
        ]),
      );
      return c.json(
        await (await waffoFor(c, waffo)).receiveWebhook(
          rawBody,
          requestHeaders,
        ),
        200,
      );
    });
  }
  return app;
}

async function waffoFor(c: Context<AppEnv>, injected?: WaffoService) {
  const service = injected ?? c.var.waffoService;
  if (service) return service;
  try {
    return await getWaffoService(c);
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(503, "waffo_unavailable");
  }
}

async function dedicatedFor(
  c: Context<AppEnv>,
  injected?: DedicatedRentalV1Service,
): Promise<DedicatedRentalV1Service> {
  const service = injected ?? c.var.dedicatedRentalV1;
  if (service) return service;
  const config = getConfig(c);
  if (config.MOT_V1_ENABLED !== "true") {
    throw new AccountError(404, "funding_link_not_found");
  }
  const db = await c.get("getDb")();
  const created = createDedicatedRentalRuntime(db, config, {
    currency: config.BILLING_CURRENCY ?? "USD",
  }).service;
  c.set("dedicatedRentalV1", created);
  return created;
}

export default createWaffoRoutes();
