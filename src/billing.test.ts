import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AccountRuntime } from "./accountRuntime.ts";
import { createApp } from "./app.ts";
import { BillingService } from "./billing.ts";
import { type CashRate, MemoryBillingStore } from "./ledger.ts";
import {
  FakeWaffoProvider,
  FakeWaffoWebhookVerifier,
  WaffoService,
} from "./waffo.ts";
import { handleAccountError } from "./accountHttp.ts";
import { createBillingRoutes } from "./routes/billing.ts";
import { createWaffoRoutes } from "./routes/waffo.ts";
import type { AppEnv } from "./types.ts";

const now = "2026-07-22T10:00:00.000Z";
const rate: CashRate = {
  rateVersion: 7,
  resource: "server_time",
  unit: "second",
  amountMinorPerUnit: 1,
  effectiveAt: now,
};

function fixture(options: {
  failCreate?: boolean;
  failCreateOnce?: boolean;
  verifier?: FakeWaffoWebhookVerifier;
} = {}) {
  let ids = 0;
  let sessionVerifications = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [rate],
    now: () => new Date(now),
    createId: (prefix) => `${prefix}_${++ids}`,
  });
  const provider = new FakeWaffoProvider({
    failCreate: options.failCreate,
    failCreateOnce: options.failCreateOnce,
  });
  const verifier = options.verifier ?? new FakeWaffoWebhookVerifier();
  const waffo = new WaffoService(billing, provider, verifier, {
    storeId: "STO_xmcl",
    environment: "test",
    minTopUpMinor: 1,
  });
  const runtime = {
    sessions: {
      verify: async (token: string) => {
        sessionVerifications += 1;
        if (token === "user") {
          return {
            sessionId: "session_user",
            familyId: "family_user",
            accountId: "account_1",
            scopes: ["account:read"],
            issuedAt: now,
            expiresAt: "2026-07-22T11:00:00.000Z",
          };
        }
        if (token === "producer") {
          return {
            sessionId: "session_producer",
            familyId: "family_producer",
            accountId: "producer_1",
            scopes: ["billing:internal"],
            issuedAt: now,
            expiresAt: "2026-07-22T11:00:00.000Z",
          };
        }
        throw new Error("unexpected token");
      },
    },
  } as AccountRuntime;
  const resolve = (_c: unknown) => Promise.resolve(runtime);
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);
  app.route("/", createBillingRoutes(billing, resolve));
  app.route("/", createWaffoRoutes(waffo, resolve));
  return {
    app,
    billing,
    waffo,
    provider,
    verifier,
    runtime,
    sessionVerifications: () => sessionVerifications,
  };
}

async function credit(waffo: WaffoService, amountMinor: number) {
  const order = await waffo.createOrder({
    accountId: "account_1",
    amountMinor,
    idempotencyKey: `credit_${amountMinor}`,
  });
  await waffo.receiveWebhook(
    JSON.stringify({
      id: `webhook_${amountMinor}`,
      timestamp: now,
      eventType: "order.completed",
      eventId: `payment_${amountMinor}`,
      storeId: "STO_xmcl",
      storeName: "XMCL",
      mode: "test",
      data: {
        orderId: `ORD_${order.orderId}`,
        buyerEmail: "buyer@example.com",
        currency: "USD",
        amount: `${Math.floor(amountMinor / 100)}.${
          String(amountMinor % 100).padStart(2, "0")
        }`,
        taxAmount: "0.00",
        productName: "XMCL balance",
        paymentStatus: "succeeded",
        orderMerchantExternalId: order.orderId,
      },
    }),
    {},
  );
}

Deno.test("billing reads and orders require session auth", async () => {
  const f = fixture();
  assert.equal((await f.app.request("/v1/billing/balance")).status, 401);
  assert.equal(
    (await f.app.request("/v1/billing/waffo/orders", { method: "POST" }))
      .status,
    401,
  );
});

Deno.test("billing order list and detail authenticate exactly once", async () => {
  const f = fixture();
  const headers = { authorization: ["Bearer", "user"].join(" ") };

  assert.equal(
    (await f.app.request("/v1/billing/orders", { headers })).status,
    200,
  );
  assert.equal(
    (await f.app.request("/v1/billing/orders/missing", { headers })).status,
    404,
  );
  assert.equal(f.sessionVerifications(), 2);
});

Deno.test("the shared Hono app registers the Billing route families", () => {
  const paths = createApp().routes.map((route) => route.path);
  assert(paths.includes("/v1/billing/balance"));
  assert(paths.includes("/v1/billing/waffo/orders"));
  assert(paths.includes("/v1/webhooks/waffo"));
});

Deno.test("Waffo order replays deterministically, conflicts on a changed intent, and never credits a provider failure", async () => {
  const f = fixture();
  const request = (amountMinor: number) =>
    f.app.request("/v1/billing/waffo/orders", {
      method: "POST",
      headers: {
        authorization: "Bearer user",
        "content-type": "application/json",
        "idempotency-key": "order_once",
      },
      body: JSON.stringify({ amountMinor }),
    });
  const first = await request(100);
  const replay = await request(100);
  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(
    (await first.json() as { orderId: string }).orderId,
    (await replay.json() as { orderId: string }).orderId,
  );
  assert.deepEqual(
    (await f.billing.orders("account_1"))[0]?.cashAmount,
    { currency: "USD", amountMinor: 100 },
  );
  assert.equal(f.provider.createCalls.length, 1);
  assert.equal((await request(101)).status, 409);
  assert.equal(f.sessionVerifications(), 3);

  const failing = fixture({ failCreate: true });
  const unavailable = await failing.app.request("/v1/billing/waffo/orders", {
    method: "POST",
    headers: {
      authorization: "Bearer user",
      "content-type": "application/json",
      "idempotency-key": "provider_failure",
    },
    body: JSON.stringify({ amountMinor: 100 }),
  });
  assert.equal(unavailable.status, 503);
  assert.equal(
    (await failing.billing.balance("account_1")).available.amountMinor,
    0,
  );

  const retrying = fixture({ failCreateOnce: true });
  const retryRequest = () =>
    retrying.app.request("/v1/billing/waffo/orders", {
      method: "POST",
      headers: {
        authorization: "Bearer user",
        "content-type": "application/json",
        "idempotency-key": "provider_retry",
      },
      body: JSON.stringify({ amountMinor: 100 }),
    });
  assert.equal((await retryRequest()).status, 503);
  const pending = (await retrying.billing.orders("account_1"))[0];
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.approvalUrl, undefined);
  assert.equal((await retryRequest()).status, 201);
  assert.equal(retrying.provider.createCalls.length, 2);
  assert.equal(
    retrying.provider.createCalls[0].orderId,
    retrying.provider.createCalls[1].orderId,
  );
});

Deno.test("a duplicate Waffo intent does not invoke the provider while its durable attempt is active", async () => {
  let ids = 0;
  const billing = new BillingService(new MemoryBillingStore(), {
    currency: "USD",
    rates: [rate],
    now: () => new Date(now),
    createId: (prefix) => `${prefix}_${++ids}`,
  });
  let providerCalls = 0;
  let began!: () => void;
  let finish!: () => void;
  const providerBegan = new Promise<void>((resolve) => {
    began = resolve;
  });
  const providerFinish = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const createProviderOrder = async (orderId: string) => {
    providerCalls += 1;
    began();
    await providerFinish;
    return {
      providerOrderId: `cs_${orderId}`,
      approvalUrl: `https://checkout.waffo.invalid/${orderId}`,
    };
  };
  const first = billing.createOrder({
    accountId: "account_1",
    idempotencyKey: "order_concurrent",
    amountMinor: 100,
    provider: "waffo",
    createProviderOrder,
  });
  await providerBegan;
  const duplicate = await billing.createOrder({
    accountId: "account_1",
    idempotencyKey: "order_concurrent",
    amountMinor: 100,
    provider: "waffo",
    createProviderOrder,
  });
  assert.equal(providerCalls, 1);
  assert.equal(duplicate.approvalUrl, undefined);
  finish();
  const completed = await first;
  const replay = await billing.createOrder({
    accountId: "account_1",
    idempotencyKey: "order_concurrent",
    amountMinor: 100,
    provider: "waffo",
    createProviderOrder,
  });
  assert.deepEqual(replay, completed);
  assert.equal(providerCalls, 1);
});

Deno.test("a stale Waffo provider attempt is recoverable with its original provider request ID", async () => {
  let ids = 0;
  let currentTime = Date.parse(now);
  const billing = new BillingService(new MemoryBillingStore(), {
    currency: "USD",
    rates: [rate],
    now: () => new Date(currentTime),
    createId: (prefix) => `${prefix}_${++ids}`,
    providerCreationRecoveryMs: 1_000,
  });
  let delayedProvider!: () => void;
  const delayed = new Promise<void>((resolve) => {
    delayedProvider = resolve;
  });
  let firstProviderStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstProviderStarted = resolve;
  });
  let initialProviderRequestId: string | undefined;
  let recoveryProviderRequestId: string | undefined;
  const first = billing.createOrder({
    accountId: "account_1",
    idempotencyKey: "order_recovery",
    amountMinor: 100,
    provider: "waffo",
    createProviderOrder: async (orderId) => {
      initialProviderRequestId = orderId;
      firstProviderStarted();
      await delayed;
      return {
        providerOrderId: `late_${orderId}`,
        approvalUrl: `https://checkout.waffo.invalid/late/${orderId}`,
      };
    },
  });
  await firstStarted;
  currentTime += 1_001;
  const recovered = await billing.createOrder({
    accountId: "account_1",
    idempotencyKey: "order_recovery",
    amountMinor: 100,
    provider: "waffo",
    createProviderOrder: async (orderId) => {
      recoveryProviderRequestId = orderId;
      return {
        providerOrderId: `cs_${orderId}`,
        approvalUrl: `https://checkout.waffo.invalid/${orderId}`,
      };
    },
  });
  delayedProvider();
  const late = await first;

  assert.equal(recovered.orderId, "order_1");
  assert.equal(initialProviderRequestId, recoveryProviderRequestId);
  assert.equal(late.orderId, recovered.orderId);
  assert.equal(late.approvalUrl, recovered.approvalUrl);
  assert.equal(
    (await billing.orders("account_1"))[0]?.approvalUrl,
    recovered.approvalUrl,
  );
});

Deno.test("verified raw Waffo webhooks credit once; invalid and duplicate bodies cannot credit twice", async () => {
  const validRaw = JSON.stringify({
    id: "webhook_valid",
    timestamp: now,
    eventType: "order.completed",
    eventId: "payment_valid",
    storeId: "STO_xmcl",
    storeName: "XMCL",
    mode: "test",
    data: {
      orderId: "ORD_waffo",
      buyerEmail: "buyer@example.com",
      currency: "USD",
      amount: "1.00",
      taxAmount: "0.00",
      productName: "XMCL balance",
      paymentStatus: "succeeded",
      orderMerchantExternalId: "order_1",
    },
  });
  const verifier = new FakeWaffoWebhookVerifier(({ rawBody }) => {
    if (rawBody !== validRaw) throw new Error("invalid signature");
    return JSON.parse(rawBody);
  });
  const f = fixture({ verifier });
  await f.app.request("/v1/billing/waffo/orders", {
    method: "POST",
    headers: {
      authorization: "Bearer user",
      "content-type": "application/json",
      "idempotency-key": "order_webhook",
    },
    body: JSON.stringify({ amountMinor: 100 }),
  });
  const invalid = await f.app.request("/v1/webhooks/waffo", {
    method: "POST",
    body: validRaw.replace('"webhook_valid"', '"webhook_invalid"'),
  });
  assert.equal(invalid.status, 401);
  assert.equal((await f.billing.balance("account_1")).available.amountMinor, 0);
  const first = await f.app.request("/v1/webhooks/waffo", {
    method: "POST",
    body: validRaw,
  });
  const duplicate = await f.app.request("/v1/webhooks/waffo", {
    method: "POST",
    body: validRaw,
  });
  assert.equal(first.status, 200);
  assert.equal(
    (await duplicate.json() as { duplicate: boolean }).duplicate,
    true,
  );
  assert.equal(
    (await f.billing.balance("account_1")).available.amountMinor,
    100,
  );
  assert.deepEqual(
    verifier.verifiedInputs.map(({ rawBody }) => rawBody),
    [
      validRaw.replace('"webhook_valid"', '"webhook_invalid"'),
      validRaw,
      validRaw,
    ],
  );
});

