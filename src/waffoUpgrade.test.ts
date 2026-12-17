import {
  assert,
  assertEquals,
  assertExists,
} from "jsr:@std/assert@1";
import { WebhookEventType } from "@waffo/pancake-ts";
import { Hono } from "hono";
import type { AccountRuntime } from "./accountRuntime.ts";
import { BillingService } from "./billing.ts";
import {
  DedicatedRentalV1Service,
  DEFAULT_DEDICATED_V1_OFFERS,
} from "./dedicatedRentalV1.ts";
import { MemoryBillingStore, MongoBillingStore } from "./ledger.ts";
import { createBillingRoutes } from "./routes/billing.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";
import { createWaffoRoutes } from "./routes/waffo.ts";
import { createXmclPlusRoutes } from "./routes/xmclPlus.ts";
import type { AppEnv } from "./types.ts";
import {
  FakeWaffoProvider,
  FakeWaffoWebhookVerifier,
  sanitizeCashierLanguage,
  sanitizeSuccessUrl,
  WaffoService,
} from "./waffo.ts";
import { XmclPlusService } from "./xmclPlus.ts";
import type { Db } from "./db.ts";

function makeTestHarness(options?: {
  now?: () => Date;
  gracePeriodMs?: number;
  graceMaxDebtMinor?: number;
  subscriptionConfigured?: boolean;
}) {
  let currentTime = new Date("2026-05-01T00:00:00.000Z");
  const now = options?.now ?? (() => new Date(currentTime));
  const setNow = (iso: string) => {
    currentTime = new Date(iso);
  };
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now,
  });
  const plus = new XmclPlusService(store, { currency: "USD", now });
  const dedicated = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now,
    dnsBaseDomain: "play.xmcl.app",
    offers: DEFAULT_DEDICATED_V1_OFFERS.map((o) => ({
      ...o,
      availabilityStatus: "available" as const,
    })),
    gracePeriodMs: options?.gracePeriodMs ?? 20 * 60 * 1000,
    graceMaxDebtMinor: options?.graceMaxDebtMinor ?? 50,
  });
  const provider = new FakeWaffoProvider({
    subscriptionConfigured: options?.subscriptionConfigured ?? true,
  });
  const verifier = new FakeWaffoWebhookVerifier();
  const waffo = new WaffoService(billing, provider, verifier, {
    storeId: "STO_TEST_1",
    environment: "test",
    now,
    plus,
    dedicated,
    recoverPaymentDue: async (accountId, at) => {
      await plus.recoverPaymentDue(accountId, at);
    },
  });

  const tokenMap = new Map<string, { accountId: string; scopes: string[] }>();
  const runtime = {
    sessions: {
      verify: async (tok: string) => {
        const entry = tokenMap.get(tok);
        if (!entry) throw new Error("unauthorized");
        return entry;
      },
    },
  } as unknown as AccountRuntime;
  const authResolver = () => Promise.resolve(runtime);

  const app = new Hono<AppEnv>();
  app.route("/", createBillingRoutes(billing, authResolver));
  app.route("/", createXmclPlusRoutes(plus, authResolver, waffo));
  app.route("/", createDedicatedRentalV1Routes(dedicated, authResolver));
  app.route("/", createWaffoRoutes(waffo, authResolver, { dedicated }));

  const issueToken = async (
    accountId: string,
    scopes = ["account:read", "account:write"],
  ) => {
    const tok = `tok_${accountId}`;
    tokenMap.set(tok, { accountId, scopes });
    return await Promise.resolve(tok);
  };

  return {
    store,
    billing,
    plus,
    dedicated,
    provider,
    verifier,
    waffo,
    app,
    setNow,
    issueToken,
  };
}

Deno.test("Together Home dual-track: Waffo subscription lifecycle, cancel/reactivate, and wallet renewDue skips Waffo", async () => {
  const h = makeTestHarness();
  const token = await h.issueToken("acc_sub_1");

  // Offer advertises subscription enabled + pass options
  const offerRes = await h.app.request("/v1/xmcl-plus/offer", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assertEquals(offerRes.status, 200);
  const offer = await offerRes.json();
  assertEquals(offer.checkoutModes.subscription.enabled, true);
  assertEquals(offer.passOptions.length, 3);
  assertEquals(offer.passOptions[0], { months: 1, amountMinor: 299 });

  // Create native subscription checkout ($2.99 bypasses $5 top-up minimum!)
  const checkoutRes = await h.app.request(
    "/v1/billing/waffo/together-home/checkout",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": "sub-1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "subscription",
        language: "zh-CN",
        successUrl: "https://xmcl.app/billing?ok=1",
      }),
    },
  );
  assertEquals(checkoutRes.status, 201);
  const order = await checkoutRes.json();
  assertEquals(order.cashAmount.amountMinor, 299);
  assertEquals(order.productKind, "subscription");
  assertEquals(order.intent.kind, "plus_subscription");
  assertEquals(h.provider.createCalls[0].productKind, "subscription");
  assertEquals(h.provider.createCalls[0].buyerIdentity, "acc_sub_1");

  // Webhook: subscription.activated
  const activatedPayload = JSON.stringify({
    id: "evt_sub_act_1",
    eventType: WebhookEventType.SubscriptionActivated,
    storeId: "STO_TEST_1",
    mode: "test",
    data: {
      orderId: "ORD_WAFFO_SUB_1",
      orderMerchantExternalId: order.orderId,
      merchantProvidedBuyerIdentity: "acc_sub_1",
      currentPeriodStart: "2026-05-01T00:00:00.000Z",
      currentPeriodEnd: "2026-06-01T00:00:00.000Z",
      paymentMethod: "card",
      paymentLast4: "4242",
    },
  });
  const wh1 = await h.waffo.receiveWebhook(activatedPayload, {});
  assertEquals(wh1, { accepted: true, duplicate: false });
  // Idempotent replay
  const wh1Dup = await h.waffo.receiveWebhook(activatedPayload, {});
  assertEquals(wh1Dup, { accepted: true, duplicate: true });

  // Order polling shows fulfilled with subscriptionId; wallet balance untouched
  const polled = await h.billing.order("acc_sub_1", order.orderId);
  assertEquals(polled.status, "completed");
  assertEquals(polled.fulfillment?.status, "fulfilled");
  assertExists(polled.fulfillment?.subscriptionId);
  assertEquals((await h.billing.balance("acc_sub_1")).available.amountMinor, 0);

  const sub = await h.plus.status("acc_sub_1");
  assertEquals(sub?.status, "active");
  assertEquals(sub?.billingSource, "waffo_subscription");
  assertEquals(sub?.providerOrderId, "ORD_WAFFO_SUB_1");
  assertEquals(sub?.paymentLast4, "4242");

  // Wallet renewDue MUST skip Waffo-managed subscriptions
  const renewResult = await h.plus.renewDue(new Date("2026-06-02T00:00:00.000Z"));
  assertEquals(renewResult.renewed.length, 0);
  assertEquals(renewResult.paymentDue.length, 0);

  // Cancel & reactivate via HTTP routes invoke provider
  const cancelRes = await h.app.request("/v1/xmcl-plus/cancel", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "cancel-1",
    },
  });
  assertEquals(cancelRes.status, 200);
  assertEquals((await cancelRes.json()).cancelAtPeriodEnd, true);
  assertEquals(h.provider.cancelCalls, ["ORD_WAFFO_SUB_1"]);

  const reactivateRes = await h.app.request("/v1/xmcl-plus/reactivate", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "reactivate-1",
    },
  });
  assertEquals(reactivateRes.status, 200);
  assertEquals((await reactivateRes.json()).cancelAtPeriodEnd, undefined);
  assertEquals(h.provider.reactivateCalls.length, 1);

  // Webhook: past_due -> payment_succeeded -> canceled
  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_sub_pd",
      eventType: WebhookEventType.SubscriptionPastDue,
      storeId: "STO_TEST_1",
      mode: "test",
      data: { orderId: "ORD_WAFFO_SUB_1" },
    }),
    {},
  );
  assertEquals((await h.plus.status("acc_sub_1"))?.status, "payment_due");

  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_sub_paid",
      eventType: WebhookEventType.SubscriptionPaymentSucceeded,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderId: "ORD_WAFFO_SUB_1",
        currentPeriodStart: "2026-06-01T00:00:00.000Z",
        currentPeriodEnd: "2026-07-01T00:00:00.000Z",
      },
    }),
    {},
  );
  const afterPay = await h.plus.status("acc_sub_1");
  assertEquals(afterPay?.status, "active");
  assertEquals(afterPay?.currentPeriodEndsAt, "2026-07-01T00:00:00.000Z");

  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_sub_can",
      eventType: WebhookEventType.SubscriptionCanceled,
      storeId: "STO_TEST_1",
      mode: "test",
      data: { orderId: "ORD_WAFFO_SUB_1" },
    }),
    {},
  );
  assertEquals((await h.plus.status("acc_sub_1"))?.status, "cancelled");
});

Deno.test("Together Home direct pass (1/3/12 months) credits & atomically debits wallet and extends active pass", async () => {
  const h = makeTestHarness();
  const token = await h.issueToken("acc_pass_1");

  const res1 = await h.app.request("/v1/billing/waffo/together-home/checkout", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "pass-1m",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ mode: "pass", months: 1 }),
  });
  assertEquals(res1.status, 201);
  const order1 = await res1.json();
  assertEquals(order1.cashAmount.amountMinor, 299);

  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_pass_1",
      eventType: WebhookEventType.OrderCompleted,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: order1.orderId,
        paymentStatus: "succeeded",
        currency: "USD",
        amount: "2.99",
      },
    }),
    {},
  );

  // Wallet reconciles to $0 (waffo_credit +299, plus_base_fee -299)
  assertEquals((await h.billing.balance("acc_pass_1")).available.amountMinor, 0);
  const sub1 = await h.plus.status("acc_pass_1");
  assertEquals(sub1?.status, "active");
  assertEquals(sub1?.currentPeriodEndsAt, "2026-06-01T00:00:00.000Z");

  // Buying a 3-month pass extends from 2026-06-01 to 2026-09-01
  const res3 = await h.app.request("/v1/billing/waffo/together-home/checkout", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "pass-3m",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ mode: "pass", months: 3 }),
  });
  assertEquals(res3.status, 201);
  const order3 = await res3.json();
  assertEquals(order3.cashAmount.amountMinor, 897);

  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_pass_3",
      eventType: WebhookEventType.OrderCompleted,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: order3.orderId,
        paymentStatus: "succeeded",
        currency: "USD",
        amount: "8.97",
      },
    }),
    {},
  );

  const sub3 = await h.plus.status("acc_pass_1");
  assertEquals(sub3?.currentPeriodEndsAt, "2026-09-01T00:00:00.000Z");
});

Deno.test("Dedicated Starter Pack one-step checkout auto-provisions service and falls back on subdomain collision", async () => {
  const h = makeTestHarness();
  const token = await h.issueToken("acc_sp_1");
  const offer = DEFAULT_DEDICATED_V1_OFFERS[0];

  // Also verify stringified numeric offerVersion ("1") is accepted
  const res = await h.app.request("/v1/billing/waffo/dedicated/starter-pack", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "sp-1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      offerId: offer.offerId,
      offerVersion: String(offer.version),
      name: "Starter Survival",
      subdomain: "starter-world",
      runtimeTopUpMinor: 500,
    }),
  });
  assertEquals(res.status, 201);
  const order = await res.json();
  assertEquals(order.cashAmount.amountMinor, offer.monthlyBaseMinor + 500);
  assertEquals(order.intent.kind, "dedicated_starter_pack");

  // Simulate another user grabbing "starter-world" while user was paying
  await h.store.transaction((state) => {
    state.balances.set("acc_other", { availableMinor: 1000, reservedMinor: 0 });
  });
  await h.dedicated.createService({
    accountId: "acc_other",
    offerId: offer.offerId,
    offerVersion: offer.version,
    subdomain: "starter-world",
    idempotencyKey: "other-grab",
  });

  // Webhook completes -> auto-creates service without conflicting subdomain, leaves $5.00 in wallet
  const wh = await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_sp_1",
      eventType: WebhookEventType.OrderCompleted,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: order.orderId,
        paymentStatus: "succeeded",
        currency: "USD",
        amount: `${Math.floor(order.cashAmount.amountMinor / 100)}.${
          String(order.cashAmount.amountMinor % 100).padStart(2, "0")
        }`,
      },
    }),
    {},
  );
  assertEquals(wh, { accepted: true, duplicate: false });

  const polled = await h.billing.order("acc_sp_1", order.orderId);
  assertEquals(polled.status, "completed");
  assertEquals(polled.fulfillment?.status, "fulfilled");
  assertExists(polled.fulfillment?.serviceId);
  assertEquals(
    (await h.billing.balance("acc_sp_1")).available.amountMinor,
    500,
  );
  const list = await h.dedicated.listServices("acc_sp_1");
  assertEquals(list.services.length, 1);
  assertEquals(list.services[0].subdomain, undefined);
});

Deno.test("Dedicated 20-minute grace period: broadcast milestones, auto-recovery on top-up, and graceful expiry", async () => {
  const h = makeTestHarness({ gracePeriodMs: 20 * 60 * 1000, graceMaxDebtMinor: 50 });
  const offer = DEFAULT_DEDICATED_V1_OFFERS[0]; // Camp: 399 base, 21/hr (2h reserve = 42)
  await h.store.transaction((state) => {
    state.balances.set("acc_grace", {
      availableMinor: offer.monthlyBaseMinor + offer.hourlyMinor * 2,
      reservedMinor: 0,
    });
  });

  const svc = await h.dedicated.createService({
    accountId: "acc_grace",
    offerId: offer.offerId,
    offerVersion: offer.version,
    idempotencyKey: "g-create",
  });
  const alloc = await h.dedicated.startService({
    accountId: "acc_grace",
    serviceId: svc.serviceId,
    idempotencyKey: "g-start",
  });
  // Wallet is now 0 available
  assertEquals((await h.billing.balance("acc_grace")).available.amountMinor, 0);

  await h.store.transaction((state) => {
    const a = state.dedicatedV1Allocations.get(alloc.allocationId)!;
    a.instanceId = "inst-1";
    a.ip = "1.2.3.4";
  });
  const enrolled = await h.dedicated.enrollAgent({
    allocationId: alloc.allocationId,
    instanceId: "inst-1",
    enrollmentToken: (await h.store.read((s) =>
      s.dedicatedV1Allocations.get(alloc.allocationId)!.enrollmentToken!
    )),
  });
  await h.dedicated.markAgentReady(enrolled.agentToken);

  // Advance to 1h40m (20m left on 2h lease, <= 30m renewal threshold) -> enters 20m grace!
  h.setNow("2026-05-01T01:40:00.000Z");
  const hb1 = await h.dedicated.agentHeartbeat(enrolled.agentToken);
  assertEquals(hb1.desiredState, "running");
  // leaseExpiresAt extended to 02:20 (original 02:00 + 20m grace)
  assertEquals(
    new Date(hb1.leaseExpiresAt).toISOString(),
    "2026-05-01T02:20:00.000Z",
  );
  assert(
    hb1.pendingCommands.some((c) => c.command.includes("grace period")),
  );

  // Advance to 02:11 (9m left) -> emits 10m warning (deduplicated on repeat)
  h.setNow("2026-05-01T02:11:00.000Z");
  const hb2 = await h.dedicated.agentHeartbeat(enrolled.agentToken);
  assert(hb2.pendingCommands.some((c) => c.command.includes("10 minutes")));
  const countBefore = hb2.pendingCommands.length;
  const hb2Repeat = await h.dedicated.agentHeartbeat(enrolled.agentToken);
  assertEquals(hb2Repeat.pendingCommands.length, countBefore);

  // Top up balance mid-grace -> recoverGraceOrPastDue clears grace & broadcasts recovery
  await h.store.transaction((state) => {
    state.balances.set("acc_grace", {
      availableMinor: 500,
      reservedMinor: state.balances.get("acc_grace")!.reservedMinor,
    });
  });
  const rec = await h.dedicated.recoverGraceOrPastDue(
    "acc_grace",
    new Date("2026-05-01T02:12:00.000Z"),
  );
  assertEquals(rec.recoveredAllocations, [alloc.allocationId]);

  const hb3 = await h.dedicated.agentHeartbeat(enrolled.agentToken);
  assertEquals(hb3.desiredState, "running");
  assert(
    hb3.pendingCommands.some((c) => c.command.includes("Balance topped up")),
  );
  const afterRec = await h.dedicated.getService("acc_grace", svc.serviceId);
  assertEquals(afterRec.activeAllocation?.graceExpiresAt, undefined);

  // Now drain wallet again and let grace expire
  await h.store.transaction((state) => {
    state.balances.get("acc_grace")!.availableMinor = 0;
  });
  h.setNow("2026-05-01T03:00:00.000Z"); // <= 30m left on new 03:12 lease
  await h.dedicated.agentHeartbeat(enrolled.agentToken);
  h.setNow("2026-05-01T03:33:00.000Z"); // past 03:32 grace end
  const hbExpired = await h.dedicated.agentHeartbeat(enrolled.agentToken);
  assertEquals(hbExpired.desiredState, "stop");
  assert(
    hbExpired.pendingCommands.some((c) => c.command.includes("Grace period ended")),
  );
});

Deno.test("Friend AA Server-Exclusive Pool: isolation, pool-first spend & release, public preview, and pool refund", async () => {
  const h = makeTestHarness();
  const ownerToken = await h.issueToken("acc_owner");
  const offer = DEFAULT_DEDICATED_V1_OFFERS[0]; // base 399, hourly 21

  await h.store.transaction((state) => {
    state.balances.set("acc_owner", {
      availableMinor: offer.monthlyBaseMinor + 10, // only $0.10 left after create
      reservedMinor: 0,
    });
  });

  const svc = await h.dedicated.createService({
    accountId: "acc_owner",
    offerId: offer.offerId,
    offerVersion: offer.version,
    name: "Friends SMP",
    subdomain: "friends-smp",
    idempotencyKey: "f-create",
  });

  // Enable share link
  const linkRes = await h.app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/funding-link`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Idempotency-Key": "fl-1",
      },
    },
  );
  assertEquals(linkRes.status, 201);
  const link = await linkRes.json();
  assertExists(link.shareCode);
  assertEquals(link.enabled, true);
  assertEquals(link.shareEnabled, true);

  // Public preview (NO auth!) leaks zero PII
  const prevRes = await h.app.request(
    `/v1/public/dedicated-funding/${link.shareCode}`,
  );
  assertEquals(prevRes.status, 200);
  const preview = await prevRes.json();
  assertEquals(preview.serviceName, "Friends SMP");
  assertEquals(preview.accountId, undefined);
  assertEquals(preview.ownerEmail, undefined);

  // Friend creates anonymous $5.00 order (NO auth!)
  const fOrderRes = await h.app.request(
    `/v1/public/dedicated-funding/${link.shareCode}/orders`,
    {
      method: "POST",
      headers: {
        "Idempotency-Key": "friend-aa-1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ amountMinor: 500, contributorLabel: "Alex" }),
    },
  );
  assertEquals(fOrderRes.status, 201);
  const fOrder = await fOrderRes.json();
  assertEquals(h.provider.createCalls.at(-1)?.buyerIdentity, undefined);

  // Webhook completes -> credits ONLY server pool, owner wallet stays at 10¢!
  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_friend_1",
      eventType: WebhookEventType.OrderCompleted,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: fOrder.orderId,
        paymentStatus: "succeeded",
        currency: "USD",
        amount: "5.00",
      },
    }),
    {},
  );
  assertEquals((await h.billing.balance("acc_owner")).available.amountMinor, 10);

  // Public status poll works for matching shareCode, 404 for wrong shareCode
  const pollOk = await h.app.request(
    `/v1/public/dedicated-funding/${link.shareCode}/orders/${fOrder.orderId}`,
  );
  assertEquals(pollOk.status, 200);
  const polledBody = await pollOk.json();
  assertEquals(polledBody.status, "completed");
  assertEquals(polledBody.order.status, "completed");
  assertEquals(polledBody.order.orderId, fOrder.orderId);
  assertEquals(polledBody.poolAvailableMinor, 500);
  assertEquals(polledBody.totalContributedMinor, 500);
  assertEquals(polledBody.contributionCount, 1);

  const pollWrong = await h.app.request(
    `/v1/public/dedicated-funding/WRONG_CODE/orders/${fOrder.orderId}`,
  );
  assertEquals(pollWrong.status, 404);

  // Together Home CANNOT touch friend pool (owner only has 10¢ < 299¢)
  let plusFailed = false;
  try {
    await h.plus.subscribe({
      accountId: "acc_owner",
      idempotencyKey: "try-plus-from-pool",
    });
  } catch {
    plusFailed = true;
  }
  assertEquals(plusFailed, true);

  // Start server -> reserves 2h entirely from pool (owner wallet untouched at 10¢!)
  const expectedReserve = offer.hourlyMinor * 2;
  const alloc = await h.dedicated.startService({
    accountId: "acc_owner",
    serviceId: svc.serviceId,
    idempotencyKey: "f-start",
  });
  assertEquals((await h.billing.balance("acc_owner")).available.amountMinor, 10);
  const midService = await h.dedicated.getService("acc_owner", svc.serviceId);
  assertEquals(
    midService.service.funding?.poolAvailableMinor,
    500 - expectedReserve,
  );
  assertEquals(midService.service.funding?.poolReservedMinor, expectedReserve);

  // Finalize after 1h -> charges 1h to pool, releases 1h back to pool
  await h.dedicated.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 3600,
    terminalStage: "released",
  });
  const afterFinal = await h.dedicated.getService("acc_owner", svc.serviceId);
  assertEquals(
    afterFinal.service.funding?.poolAvailableMinor,
    500 - offer.hourlyMinor,
  );
  assertEquals(afterFinal.service.funding?.poolReservedMinor, 0);
  assertEquals((await h.billing.balance("acc_owner")).available.amountMinor, 10);

  // Refund of friend contribution debits pool, NOT owner wallet
  await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_friend_ref",
      eventType: WebhookEventType.RefundSucceeded,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: fOrder.orderId,
        refundStatus: "succeeded",
        currency: "USD",
        amount: "1.00",
      },
    }),
    {},
  );
  const afterRef = await h.dedicated.getService("acc_owner", svc.serviceId);
  assertEquals(
    afterRef.service.funding?.poolAvailableMinor,
    500 - offer.hourlyMinor - 100,
  );
  assertEquals((await h.billing.balance("acc_owner")).available.amountMinor, 10);

  // Revoke share link -> public preview returns 404
  const delRes = await h.app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/funding-link`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Idempotency-Key": "fl-del",
      },
    },
  );
  assertEquals(delRes.status, 200);
  const prevGone = await h.app.request(
    `/v1/public/dedicated-funding/${link.shareCode}`,
  );
  assertEquals(prevGone.status, 404);
});

Deno.test("Checkout polish: sanitizeSuccessUrl blocks open redirects & sanitizeCashierLanguage normalizes locales", () => {
  assertEquals(
    sanitizeSuccessUrl("https://evil.example/phish", "https://xmcl.app/ok"),
    "https://xmcl.app/ok",
  );
  assertEquals(
    sanitizeSuccessUrl("http://xmcl.app/insecure", "https://xmcl.app/ok"),
    "https://xmcl.app/ok",
  );
  assertEquals(
    sanitizeSuccessUrl("https://preview.xmcl-page.pages.dev/done", "https://xmcl.app/ok"),
    "https://preview.xmcl-page.pages.dev/done",
  );
  assertEquals(sanitizeCashierLanguage("zh-CN"), "zh-Hans");
  assertEquals(sanitizeCashierLanguage("zh-Hans"), "zh-Hans");
  assertEquals(sanitizeCashierLanguage("zh-HK"), "zh-Hant-HK");
  assertEquals(sanitizeCashierLanguage("zh-TW"), "zh-Hant-TW");
  assertEquals(sanitizeCashierLanguage("zh-Hant-TW"), "zh-Hant-TW");
  assertEquals(sanitizeCashierLanguage("ja"), "ja-JP");
  assertEquals(sanitizeCashierLanguage("ko"), "ko-KR");
  assertEquals(sanitizeCashierLanguage("fr"), undefined);
  assertEquals(sanitizeCashierLanguage("de"), undefined);
  assertEquals(sanitizeCashierLanguage("ar"), undefined);
  assertEquals(sanitizeCashierLanguage("unknown-xx"), undefined);
});

Deno.test("Together Home direct pass webhook stays 200 and records failed fulfillment if prior negative balance prevents debit", async () => {
  const h = makeTestHarness();
  const token = await h.issueToken("acc_neg");
  // Simulate prior negative balance (e.g., post-spend refund)
  await h.store.transaction((state) => {
    state.balances.set("acc_neg", { availableMinor: -500, reservedMinor: 0 });
  });
  const res = await h.app.request("/v1/billing/waffo/together-home/checkout", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "pass-neg",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ mode: "pass", months: 1 }),
  });
  assertEquals(res.status, 201);
  const order = await res.json();

  const wh = await h.waffo.receiveWebhook(
    JSON.stringify({
      id: "evt_pass_neg",
      eventType: WebhookEventType.OrderCompleted,
      storeId: "STO_TEST_1",
      mode: "test",
      data: {
        orderMerchantExternalId: order.orderId,
        paymentStatus: "succeeded",
        currency: "USD",
        amount: "2.99",
      },
    }),
    {},
  );
  assertEquals(wh, { accepted: true, duplicate: false });
  const polled = await h.billing.order("acc_neg", order.orderId);
  assertEquals(polled.status, "completed");
  assertEquals(polled.fulfillment?.status, "failed");
  assertEquals(polled.fulfillment?.errorCode, "insufficient_balance");
  // Credit was still preserved (-500 + 299 = -201)
  assertEquals((await h.billing.balance("acc_neg")).available.amountMinor, -201);
});

Deno.test("Backward-compatible deserializeState loads legacy Mongo document missing all new fields", async () => {
  const legacyDoc = {
    _id: "billing-state-v1",
    version: 1,
    state: {
      balances: [["acc_legacy", { availableMinor: 100, reservedMinor: 0 }]],
      ledger: [],
      idempotencies: [],
      orders: [],
      ordersByProviderId: [],
      authorizations: [],
      settlementsByEventId: [],
      settlements: [],
      streams: [],
      webhookEventIds: [],
      webhookRawBodies: [],
      adminOperations: [],
      sharedHostingSubscriptions: [],
      sharedRuntimeWatermarks: [],
    },
  };
  const fakeDb = {
    collection: () => ({
      updateOne: () => Promise.resolve({ matchedCount: 1, modifiedCount: 1 }),
      findOne: () => Promise.resolve(legacyDoc),
      findOneAndUpdate: () => Promise.resolve(legacyDoc),
    }),
  } as unknown as Db;

  const store = new MongoBillingStore(fakeDb);
  const result = await store.read((state) => ({
    bal: state.balances.get("acc_legacy")?.availableMinor,
    poolSize: state.dedicatedPoolBalances.size,
    linksSize: state.dedicatedFundingLinks.size,
    poolLedgerLen: state.dedicatedPoolLedger.length,
  }));
  assertEquals(result, {
    bal: 100,
    poolSize: 0,
    linksSize: 0,
    poolLedgerLen: 0,
  });
});

Deno.test("starter route preserves local 422 and emits only safe rejection reasons", async () => {
  const h = makeTestHarness();
  const token = await h.issueToken("acc_reject");
  const offer = DEFAULT_DEDICATED_V1_OFFERS[0];
  const logs: string[] = [];
  const original = console.info;
  console.info = (line) => logs.push(line);
  try {
    for (const offerVersion of ["private.invalid", offer.version + 1000]) {
      const response = await h.app.request("/v1/billing/waffo/dedicated/starter-pack", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Idempotency-Key": "private-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ offerId: offer.offerId, offerVersion, name: "private-name" }),
      });
      assertEquals(response.status, 422);
    }
  } finally {
    console.info = original;
  }
  assertEquals(logs.length, 2);
  assertEquals(logs.join("").includes("private"), false);
  assertEquals(logs.join("").includes(token), false);
  assertEquals(JSON.parse(logs[0]).event, "starter_rejected");
  assertEquals(JSON.parse(logs[0]).reason, "invalid_offer_version");
  assertEquals(JSON.parse(logs[1]).reason, "dedicated_offer_not_found");
});
