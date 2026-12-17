import { lodge } from "./lodgeEvents.ts";
import {
  type CashierLanguage,
  type PaymentMethod,
  TaxCategory,
  WaffoPancake,
  WaffoPancakeError,
  type WebhookEvent,
  type WebhookEventData,
  WebhookEventType,
} from "@waffo/pancake-ts";
import { createHash, createSign } from "node:crypto";
import { AccountError } from "./account.ts";
import type {
  BillingService,
  ProviderReconciliationResult,
  PublicOrder,
} from "./billing.ts";
import type { BillingOrderIntent, Money } from "./ledger.ts";
import type { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import {
  plusPassAmountMinor,
  XMCL_PLUS_OFFER,
  type XmclPlusPassMonths,
  type XmclPlusService,
} from "./xmclPlus.ts";

const VALID_CASHIER_LANGUAGES = new Set<CashierLanguage>([
  "en",
  "pt-BR",
  "es-MX",
  "id-ID",
  "vi-VN",
  "ru-RU",
  "en-KE",
  "es-PE",
  "es-CO",
  "es-CL",
  "zh-Hant-TW",
  "zh-Hant-HK",
  "th-TH",
  "ja-JP",
  "en-NG",
  "ko-KR",
  "en-HK",
  "zh-Hans-HK",
  "pl-PL",
  "tr-TR",
  "zh-Hans",
  "ms-MY",
]);

export function sanitizeCashierLanguage(
  raw: unknown,
): CashierLanguage | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (VALID_CASHIER_LANGUAGES.has(trimmed as CashierLanguage)) {
    return trimmed as CashierLanguage;
  }
  const lower = trimmed.toLowerCase().replaceAll("_", "-");
  if (lower.startsWith("zh")) {
    if (lower.includes("hans") && lower.includes("hk")) return "zh-Hans-HK";
    if (lower.includes("hk")) return "zh-Hant-HK";
    if (lower.includes("tw") || lower.includes("hant")) return "zh-Hant-TW";
    return "zh-Hans";
  }
  if (lower.startsWith("ja") || lower === "jp") return "ja-JP";
  if (lower.startsWith("ko")) return "ko-KR";
  if (lower.startsWith("ru")) return "ru-RU";
  if (lower.startsWith("pt")) return "pt-BR";
  if (lower.startsWith("es")) return "es-MX";
  if (lower.startsWith("vi")) return "vi-VN";
  if (lower.startsWith("id")) return "id-ID";
  if (lower.startsWith("pl")) return "pl-PL";
  if (lower.startsWith("tr")) return "tr-TR";
  if (lower.startsWith("th")) return "th-TH";
  if (lower.startsWith("ms")) return "ms-MY";
  if (lower.startsWith("en")) return "en";
  return undefined;
}

export function sanitizeSuccessUrl(
  raw: unknown,
  fallback?: string,
): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return fallback;
    const host = parsed.hostname.toLowerCase();
    const allowed = host === "xmcl.app" ||
      host.endsWith(".xmcl.app") ||
      host.endsWith(".xmcl-page.pages.dev");
    if (!allowed) return fallback;
    return parsed.toString();
  } catch {
    return fallback;
  }
}

export function sanitizeContributorLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  // deno-lint-ignore no-control-regex
  const cleaned = raw.replace(/[\r\n\x00-\x1f\x7f]/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 32);
}

export interface WaffoCheckoutInput {
  orderId: string;
  amount: Money;
  productKind?: "onetime" | "subscription";
  buyerIdentity?: string;
  buyerEmail?: string;
  language?: string;
  successUrl?: string;
  metadata?: Record<string, string>;
  includePaymentMethods?: PaymentMethod[];
}

export interface WaffoCheckoutProvider {
  createCheckout(input: WaffoCheckoutInput): Promise<{
    providerOrderId: string;
    approvalUrl: string;
  }>;
  cancelSubscription?(providerOrderId: string): Promise<{
    orderId: string;
    status: string;
  }>;
  reactivateSubscription?(input: {
    buyerIdentity: string;
    providerOrderId: string;
  }): Promise<{ orderId: string; status: string }>;
  isSubscriptionConfigured?(): Promise<boolean>;
}

export interface WaffoWebhookVerifier {
  verify(input: {
    rawBody: string;
    signature?: string;
  }): WebhookEvent<WebhookEventData>;
}

export interface WaffoSdkOptions {
  merchantId: string;
  privateKey: string;
  storeId: string;
  productId?: string;
  plusSubscriptionProductId?: string;
  environment: "test" | "prod";
  successUrl?: string;
  apiBaseUrl?: string;
  webhookPublicKey?: string;
  fetchImpl?: typeof fetch;
}

function displayAmount(amountMinor: number) {
  return `${Math.floor(amountMinor / 100)}.${
    String(amountMinor % 100).padStart(2, "0")
  }`;
}

function normalizePrivateKey(raw: string) {
  const normalized = raw.replaceAll("\\n", "\n").replaceAll("\r\n", "\n")
    .trim();
  if (
    normalized.includes("-----BEGIN PRIVATE KEY-----") ||
    normalized.includes("-----BEGIN RSA PRIVATE KEY-----")
  ) {
    return normalized;
  }
  const base64 = normalized.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(base64)) {
    throw new Error("Waffo private key is not valid PEM or base64");
  }
  const wrapped = base64.match(/.{1,64}/g)?.join("\n");
  if (!wrapped) throw new Error("Waffo private key is empty");
  return `-----BEGIN PRIVATE KEY-----\n${wrapped}\n-----END PRIVATE KEY-----`;
}

function paymentAmount(currency: unknown, amount: unknown): Money {
  if (
    typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
    typeof amount !== "string"
  ) {
    throw new AccountError(422, "invalid_webhook_payload");
  }

  const match = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(amount);
  if (!match) throw new AccountError(422, "invalid_webhook_payload");
  const amountMinor = Number(match[1]) * 100 +
    Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AccountError(422, "invalid_webhook_payload");
  }
  return { currency, amountMinor };
}

function refundAmounts(
  data: WebhookEventData,
): { providerRefunded: Money; cashRefunded?: Money } {
  const refunded = paymentAmount(data.currency, data.amount);
  if (data.subtotal === undefined || data.total === undefined) {
    return { providerRefunded: refunded };
  }
  const subtotal = paymentAmount(data.currency, data.subtotal);
  const total = paymentAmount(data.currency, data.total);
  if (
    subtotal.amountMinor > total.amountMinor ||
    refunded.amountMinor > total.amountMinor
  ) {
    throw new AccountError(422, "invalid_webhook_payload");
  }
  const amountMinor = Math.round(
    refunded.amountMinor * subtotal.amountMinor / total.amountMinor,
  );
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AccountError(422, "invalid_webhook_payload");
  }
  return {
    providerRefunded: refunded,
    cashRefunded: { currency: refunded.currency, amountMinor },
  };
}

export class WaffoSdkProvider
  implements WaffoCheckoutProvider, WaffoWebhookVerifier {
  private readonly client: WaffoPancake;
  private discoveredProductId?: Promise<string>;
  private discoveredPlusSubProductId?: Promise<string | null>;

  constructor(private readonly options: WaffoSdkOptions) {
    if (
      !options.merchantId || !options.privateKey || !options.storeId
    ) {
      throw new Error("Complete Waffo provider settings are required");
    }
    this.client = new WaffoPancake({
      merchantId: options.merchantId,
      privateKey: options.privateKey,
      ...(options.apiBaseUrl ? { baseUrl: options.apiBaseUrl } : {}),
      ...(options.webhookPublicKey
        ? { webhookPublicKey: options.webhookPublicKey }
        : {}),
      ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    });
  }

  private async resolveProductId() {
    if (this.options.productId) return this.options.productId;
    this.discoveredProductId ??= this.discoverProductId().catch((error) => {
      this.discoveredProductId = undefined;
      throw error;
    });
    return await this.discoveredProductId;
  }

  private async resolvePlusSubscriptionProductId(): Promise<string> {
    if (this.options.plusSubscriptionProductId) {
      return this.options.plusSubscriptionProductId;
    }
    this.discoveredPlusSubProductId ??= this.discoverPlusSubscriptionProductId()
      .catch(() => {
        this.discoveredPlusSubProductId = undefined;
        return null;
      });
    const resolved = await this.discoveredPlusSubProductId;
    if (!resolved) {
      throw new AccountError(503, "waffo_subscription_not_configured");
    }
    return resolved;
  }

  async isSubscriptionConfigured(): Promise<boolean> {
    if (this.options.plusSubscriptionProductId) return true;
    try {
      this.discoveredPlusSubProductId ??= this
        .discoverPlusSubscriptionProductId().catch(() => {
          this.discoveredPlusSubProductId = undefined;
          return null;
        });
      return Boolean(await this.discoveredPlusSubProductId);
    } catch {
      return false;
    }
  }

  private async discoverPlusSubscriptionProductId(): Promise<string | null> {
    const result = await this.client.graphql.query<{
      subscriptionProducts?: Array<{
        id?: unknown;
        metadata?: unknown;
      }>;
    }>({
      query: `query XmclPlusSubscriptionProducts($storeId: String!) {
        subscriptionProducts(
          storeId: $storeId
          filter: { status: { eq: "active" } }
        ) {
          id
          metadata
        }
      }`,
      variables: { storeId: this.options.storeId },
    });
    const matches = (result.data?.subscriptionProducts ?? []).filter(
      (product) => {
        if (
          typeof product.id !== "string" ||
          !/^PROD_[A-Za-z0-9]{22}$/.test(product.id)
        ) {
          return false;
        }
        let metadata = product.metadata;
        if (typeof metadata === "string") {
          try {
            metadata = JSON.parse(metadata);
          } catch {
            return false;
          }
        }
        if (
          !metadata || typeof metadata !== "object" || Array.isArray(metadata)
        ) {
          return false;
        }
        const values = metadata as Record<string, unknown>;
        return values.xmclProductType === "together_home_subscription";
      },
    );
    if (result.errors?.length || matches.length !== 1) {
      return null;
    }
    return matches[0].id as string;
  }

  private async discoverProductId() {
    const result = await this.client.graphql.query<{
      onetimeProducts?: Array<{
        id?: unknown;
        metadata?: unknown;
      }>;
    }>({
      query: `query XmclCashTopUpProducts($storeId: String!) {
        onetimeProducts(
          storeId: $storeId
          filter: { status: { eq: "active" } }
        ) {
          id
          metadata
        }
      }`,
      variables: { storeId: this.options.storeId },
    });
    const matches = (result.data?.onetimeProducts ?? []).filter((product) => {
      if (
        typeof product.id !== "string" ||
        !/^PROD_[A-Za-z0-9]{22}$/.test(product.id)
      ) {
        return false;
      }
      let metadata = product.metadata;
      if (typeof metadata === "string") {
        try {
          metadata = JSON.parse(metadata);
        } catch {
          return false;
        }
      }
      if (
        !metadata || typeof metadata !== "object" || Array.isArray(metadata)
      ) {
        return false;
      }
      const values = metadata as Record<string, unknown>;
      return values.xmclProductType === "cash_top_up" &&
        values.billingModel === "monthly_base_plus_hourly" &&
        values.checkoutAmount === "server_dynamic_price_snapshot" &&
        values.settlementOwner === "xmcl_ledger";
    });
    if (result.errors?.length || matches.length !== 1) {
      throw new AccountError(503, "waffo_provider_unavailable");
    }
    return matches[0].id as string;
  }

  private async postSignedAction<T>(
    path: string,
    params: Record<string, unknown>,
    rejected?: () => void,
  ): Promise<T> {
    const body = JSON.stringify(params);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const bodyHash = createHash("sha256").update(body).digest("base64");
    const signer = createSign("sha256");
    signer.update(`POST\n${path}\n${timestamp}\n${bodyHash}`);
    const signature = signer.sign(
      normalizePrivateKey(this.options.privateKey),
      "base64",
    );
    const idempotencyKey = createHash("sha256").update(
      `${this.options.merchantId}:${path}:${body}`,
    ).digest("hex");
    const response = await (this.options.fetchImpl ?? fetch)(
      `${
        (this.options.apiBaseUrl ?? "https://api.waffo.ai").replace(
          /\/+$/,
          "",
        )
      }${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Merchant-Id": this.options.merchantId,
          "X-Timestamp": timestamp,
          "X-Signature": signature,
          "X-Idempotency-Key": idempotencyKey,
        },
        body,
      },
    );
    if (response.status >= 400 && response.status < 500) rejected?.();
    const envelope = await response.json() as {
      data?: T;
      errors?: unknown[];
    };
    if (envelope.errors?.length) rejected?.();
    if (!response.ok || envelope.errors?.length || !envelope.data) {
      throw new AccountError(503, "waffo_provider_unavailable");
    }
    return envelope.data;
  }

  async createCheckout(input: WaffoCheckoutInput) {
    let rejected = false;
    const context = {
      order: input.orderId,
      kind: input.metadata?.xmclIntentKind,
    };
    try {
      const productId = input.productKind === "subscription"
        ? await this.resolvePlusSubscriptionProductId()
        : await this.resolveProductId();
      const language = sanitizeCashierLanguage(input.language);
      const successUrl = sanitizeSuccessUrl(
        input.successUrl,
        this.options.successUrl,
      );
      const params: Record<string, unknown> = {
        productId,
        currency: input.amount.currency,
        priceSnapshot: {
          amount: displayAmount(input.amount.amountMinor),
          taxCategory: TaxCategory.SaaS,
        },
        orderMerchantExternalId: input.orderId,
        metadata: {
          xmclOrderId: input.orderId,
          ...(input.metadata ?? {}),
        },
        ...(successUrl ? { successUrl } : {}),
        ...(language ? { language } : {}),
        ...(input.buyerEmail ? { buyerEmail: input.buyerEmail } : {}),
        ...(input.includePaymentMethods?.length
          ? { includePaymentMethods: input.includePaymentMethods }
          : {}),
      };

      const sessionPromise = this.postSignedAction<{
        sessionId?: unknown;
        checkoutUrl?: unknown;
      }>("/v1/actions/checkout/create-session", params, () => {
        rejected = true;
      });

      const tokenPromise = input.buyerIdentity
        ? this.postSignedAction<{ token?: unknown }>(
          "/v1/actions/auth/issue-session-token",
          {
            storeId: this.options.storeId,
            buyerIdentity: input.buyerIdentity,
          },
        ).then((res) => (typeof res.token === "string" ? res.token : undefined))
          .catch(() => undefined)
        : Promise.resolve(undefined);

      const [sessionData, sessionToken] = await Promise.all([
        sessionPromise,
        tokenPromise,
      ]);

      if (
        typeof sessionData?.sessionId !== "string" ||
        typeof sessionData.checkoutUrl !== "string"
      ) {
        throw new AccountError(503, "waffo_provider_unavailable");
      }
      lodge("checkout", context);
      const approvalUrl = sessionToken
        ? `${sessionData.checkoutUrl}#token=${encodeURIComponent(sessionToken)}`
        : sessionData.checkoutUrl;
      return {
        providerOrderId: sessionData.sessionId,
        approvalUrl,
      };
    } catch (error) {
      lodge(rejected ? "checkout_rejected" : "checkout_error", context);
      if (
        error instanceof WaffoPancakeError || error instanceof TypeError ||
        error instanceof SyntaxError
      ) {
        throw new AccountError(503, "waffo_provider_unavailable");
      }
      throw error;
    }
  }

  async cancelSubscription(
    providerOrderId: string,
  ): Promise<{ orderId: string; status: string }> {
    try {
      const result = await this.client.orders.cancelSubscription({
        orderId: providerOrderId,
      });
      return {
        orderId: result.orderId,
        status: String(result.status),
      };
    } catch (error) {
      if (
        error instanceof WaffoPancakeError || error instanceof TypeError ||
        error instanceof SyntaxError
      ) {
        throw new AccountError(503, "waffo_provider_unavailable");
      }
      throw error;
    }
  }

  async reactivateSubscription(input: {
    buyerIdentity: string;
    providerOrderId: string;
  }): Promise<{ orderId: string; status: string }> {
    try {
      const issued = await this.client.auth.issueSessionToken({
        storeId: this.options.storeId,
        buyerIdentity: input.buyerIdentity,
      });
      const result = await this.client.customer(issued.token)
        .reactivateSubscription({
          orderId: input.providerOrderId,
        });
      return {
        orderId: result.orderId,
        status: String(result.status),
      };
    } catch (error) {
      if (
        error instanceof WaffoPancakeError || error instanceof TypeError ||
        error instanceof SyntaxError
      ) {
        throw new AccountError(503, "waffo_provider_unavailable");
      }
      throw error;
    }
  }

  verify(input: { rawBody: string; signature?: string }) {
    return this.client.webhooks.verify<WebhookEventData>(
      input.rawBody,
      input.signature,
      { environment: this.options.environment },
    );
  }
}

export interface WaffoWebhookResult {
  accepted: true;
  duplicate: boolean;
}

export const DEFAULT_MIN_TOP_UP_MINOR = 500;
export const MAX_PUBLIC_FUNDING_MINOR = 50_000;
export const MAX_STARTER_PACK_TOP_UP_MINOR = 50_000;

export class WaffoService {
  private readonly minTopUpMinor: number;

  constructor(
    private readonly billing: BillingService,
    private readonly provider: WaffoCheckoutProvider,
    private readonly verifier: WaffoWebhookVerifier,
    private readonly expected: {
      storeId: string;
      environment: "test" | "prod";
      recoverPaymentDue?: (
        accountId: string,
        at: Date,
        specificServiceId?: string,
      ) => Promise<unknown>;
      plus?: XmclPlusService;
      dedicated?: DedicatedRentalV1Service;
      now?: () => Date;
      minTopUpMinor?: number;
    },
  ) {
    this.minTopUpMinor = expected.minTopUpMinor ?? DEFAULT_MIN_TOP_UP_MINOR;
  }

  async isSubscriptionConfigured(): Promise<boolean> {
    if (!this.provider.isSubscriptionConfigured) return false;
    return await this.provider.isSubscriptionConfigured();
  }

  async cancelProviderSubscription(providerOrderId: string) {
    if (!this.provider.cancelSubscription) {
      throw new AccountError(503, "waffo_provider_unavailable");
    }
    return await this.provider.cancelSubscription(providerOrderId);
  }

  async reactivateProviderSubscription(input: {
    buyerIdentity: string;
    providerOrderId: string;
  }) {
    if (!this.provider.reactivateSubscription) {
      throw new AccountError(503, "waffo_provider_unavailable");
    }
    return await this.provider.reactivateSubscription(input);
  }

  async createOrder(input: {
    accountId: string;
    idempotencyKey: string;
    amountMinor: number;
    language?: string;
    successUrl?: string;
  }): Promise<PublicOrder> {
    if (
      typeof input.amountMinor !== "number" ||
      !Number.isSafeInteger(input.amountMinor) ||
      input.amountMinor < this.minTopUpMinor
    ) {
      throw new AccountError(422, "top_up_below_minimum");
    }
    return await this.billing.createOrder({
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      amountMinor: input.amountMinor,
      provider: "waffo",
      intent: { kind: "wallet_top_up" },
      productKind: "onetime",
      createProviderOrder: (orderId, amount) =>
        this.provider.createCheckout({
          orderId,
          amount,
          productKind: "onetime",
          buyerIdentity: input.accountId,
          language: input.language,
          successUrl: input.successUrl,
          metadata: { xmclIntentKind: "wallet_top_up" },
        }),
    });
  }

  async createTogetherHomeCheckout(input: {
    accountId: string;
    idempotencyKey: string;
    mode: "subscription" | "pass";
    months?: XmclPlusPassMonths;
    language?: string;
    successUrl?: string;
  }): Promise<PublicOrder> {
    if (input.mode !== "subscription" && input.mode !== "pass") {
      throw new AccountError(422, "invalid_checkout_mode");
    }
    if (input.mode === "subscription") {
      if (this.expected.plus) {
        const existing = await this.expected.plus.status(input.accountId);
        if (
          existing &&
          (existing.status === "active" || existing.status === "payment_due")
        ) {
          throw new AccountError(409, "plus_subscription_exists");
        }
      }
      const intent: BillingOrderIntent = { kind: "plus_subscription" };
      return await this.billing.createOrder({
        accountId: input.accountId,
        idempotencyKey: input.idempotencyKey,
        amountMinor: XMCL_PLUS_OFFER.monthlyPriceMinor,
        provider: "waffo",
        intent,
        productKind: "subscription",
        createProviderOrder: (orderId, amount) =>
          this.provider.createCheckout({
            orderId,
            amount,
            productKind: "subscription",
            buyerIdentity: input.accountId,
            language: input.language,
            successUrl: input.successUrl,
            metadata: {
              xmclIntentKind: "plus_subscription",
              xmclAccountId: input.accountId,
            },
          }),
      });
    }

    const months: XmclPlusPassMonths = input.months ?? 1;
    if (months !== 1 && months !== 3 && months !== 12) {
      throw new AccountError(422, "invalid_plus_pass_months");
    }
    const amountMinor = plusPassAmountMinor(months);
    const intent: BillingOrderIntent = { kind: "plus_pass", months };
    return await this.billing.createOrder({
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      amountMinor,
      provider: "waffo",
      intent,
      productKind: "onetime",
      createProviderOrder: (orderId, amount) =>
        this.provider.createCheckout({
          orderId,
          amount,
          productKind: "onetime",
          buyerIdentity: input.accountId,
          language: input.language,
          successUrl: input.successUrl,
          metadata: {
            xmclIntentKind: "plus_pass",
            xmclMonths: String(months),
          },
        }),
    });
  }

  async createDedicatedStarterPackCheckout(input: {
    accountId: string;
    idempotencyKey: string;
    offerId: string;
    offerVersion: number;
    name?: string;
    subdomain?: string;
    runtimeTopUpMinor?: number;
    language?: string;
    successUrl?: string;
  }): Promise<PublicOrder> {
    if (!this.expected.dedicated) {
      throw new AccountError(503, "dedicated_unavailable");
    }
    const runtimeTopUpMinor = input.runtimeTopUpMinor ?? 500;
    if (
      typeof runtimeTopUpMinor !== "number" ||
      !Number.isSafeInteger(runtimeTopUpMinor) ||
      (runtimeTopUpMinor !== 0 &&
        (runtimeTopUpMinor < 500 ||
          runtimeTopUpMinor > MAX_STARTER_PACK_TOP_UP_MINOR))
    ) {
      throw new AccountError(422, "invalid_starter_pack_top_up");
    }
    const validated = await this.expected.dedicated.validateCreateInput({
      offerId: input.offerId,
      offerVersion: input.offerVersion,
      name: input.name,
      subdomain: input.subdomain,
    });
    const totalAmountMinor = validated.offer.monthlyBaseMinor +
      runtimeTopUpMinor;
    const intent: BillingOrderIntent = {
      kind: "dedicated_starter_pack",
      offerId: validated.offer.offerId,
      offerVersion: validated.offer.version,
      name: validated.name,
      ...(validated.subdomain ? { subdomain: validated.subdomain } : {}),
      runtimeTopUpMinor,
    };
    return await this.billing.createOrder({
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      amountMinor: totalAmountMinor,
      provider: "waffo",
      intent,
      productKind: "onetime",
      createProviderOrder: (orderId, amount) =>
        this.provider.createCheckout({
          orderId,
          amount,
          productKind: "onetime",
          buyerIdentity: input.accountId,
          language: input.language,
          successUrl: input.successUrl,
          metadata: {
            xmclIntentKind: "dedicated_starter_pack",
            xmclOfferId: validated.offer.offerId,
          },
        }),
    });
  }

  async createPublicDedicatedFundingOrder(input: {
    shareCode: string;
    idempotencyKey: string;
    amountMinor: number;
    contributorLabel?: string;
    language?: string;
    successUrl?: string;
  }): Promise<PublicOrder> {
    if (!this.expected.dedicated) {
      throw new AccountError(503, "dedicated_unavailable");
    }
    if (
      typeof input.amountMinor !== "number" ||
      !Number.isSafeInteger(input.amountMinor) ||
      input.amountMinor < this.minTopUpMinor ||
      input.amountMinor > MAX_PUBLIC_FUNDING_MINOR
    ) {
      throw new AccountError(422, "invalid_funding_amount");
    }
    const resolved = await this.expected.dedicated.resolveActiveFundingLink(
      input.shareCode,
    );
    const contributorLabel = sanitizeContributorLabel(input.contributorLabel);
    const intent: BillingOrderIntent = {
      kind: "dedicated_service_funding",
      serviceId: resolved.serviceId,
      shareCode: resolved.shareCode,
      ...(contributorLabel ? { contributorLabel } : {}),
    };
    return await this.billing.createOrder({
      accountId: resolved.accountId,
      idempotencyKey: input.idempotencyKey,
      idempotencyScopePrefix: `public_funding:${resolved.shareCode}`,
      amountMinor: input.amountMinor,
      provider: "waffo",
      intent,
      productKind: "onetime",
      createProviderOrder: (orderId, amount) =>
        this.provider.createCheckout({
          orderId,
          amount,
          productKind: "onetime",
          // Anonymous friend checkout: omit buyerIdentity
          language: input.language,
          successUrl: input.successUrl,
          metadata: {
            xmclIntentKind: "dedicated_service_funding",
            xmclServiceId: resolved.serviceId,
          },
        }),
    });
  }

  async getPublicDedicatedFundingOrderStatus(
    shareCode: string,
    orderId: string,
  ): Promise<{
    order: PublicOrder;
    orderId: string;
    status: PublicOrder["status"];
    cashAmount: Money;
    fulfillment?: PublicOrder["fulfillment"];
    poolAvailableMinor: number;
    estimatedHoursFromPool: number;
    totalContributedMinor: number;
    contributionCount: number;
  }> {
    if (!this.expected.dedicated) {
      throw new AccountError(503, "dedicated_unavailable");
    }
    const order = await this.billing.getOrderInternal(orderId);
    if (
      !order ||
      order.intent?.kind !== "dedicated_service_funding" ||
      order.intent.shareCode !== shareCode
    ) {
      throw new AccountError(404, "order_not_found");
    }
    const preview = await this.expected.dedicated.getPublicFundingPreview(
      shareCode,
    );
    const pubOrder: PublicOrder = {
      orderId: order.orderId,
      cashAmount: order.amount,
      ...(order.approvalUrl ? { approvalUrl: order.approvalUrl } : {}),
      status: order.status,
      ...(order.intent ? { intent: structuredClone(order.intent) } : {}),
      ...(order.fulfillment
        ? { fulfillment: structuredClone(order.fulfillment) }
        : {}),
      ...(order.productKind ? { productKind: order.productKind } : {}),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt ?? order.createdAt,
    };
    return {
      order: pubOrder,
      orderId: order.orderId,
      status: order.status,
      cashAmount: order.amount,
      ...(order.fulfillment ? { fulfillment: order.fulfillment } : {}),
      poolAvailableMinor: preview.poolAvailableMinor,
      estimatedHoursFromPool: preview.estimatedHoursFromPool,
      totalContributedMinor: preview.totalContributedMinor,
      contributionCount: preview.contributionCount,
    };
  }

  async reconcilePendingOrders(at: Date, limit?: number) {
    const candidates = await this.billing.stalePendingProviderOrders(
      "waffo",
      at,
      limit,
    );
    const result = {
      attempted: [] as string[],
      finalized: [] as string[],
      stillPending: [] as string[],
      failed: [] as string[],
    };
    for (const candidate of candidates) {
      const outcome: ProviderReconciliationResult = await this.billing
        .reconcilePendingProviderOrder(
          candidate.orderId,
          "waffo",
          async (orderId, amount) => {
            const order = await this.billing.getOrderInternal(orderId);
            if (!order) throw new AccountError(404, "order_not_found");
            const intent = order.intent;
            return this.provider.createCheckout({
              orderId,
              amount,
              productKind: order.productKind,
              ...(intent?.kind === "wallet_top_up" ? {
                buyerIdentity: order.accountId,
                metadata: { xmclIntentKind: intent.kind },
              } : {}),
              ...(intent?.kind === "dedicated_starter_pack" ? {
                buyerIdentity: order.accountId,
                metadata: { xmclIntentKind: intent.kind, xmclOfferId: intent.offerId },
              } : {}),
              ...(intent?.kind === "dedicated_service_funding" ? {
                metadata: { xmclIntentKind: intent.kind, xmclServiceId: intent.serviceId },
              } : {}),
              ...(intent?.kind === "plus_subscription" ||
                  intent?.kind === "plus_pass"
                ? {
                  buyerIdentity: order.accountId,
                  metadata: intent.kind === "plus_subscription"
                    ? {
                      xmclIntentKind: intent.kind,
                      xmclAccountId: order.accountId,
                    }
                    : {
                      xmclIntentKind: intent.kind,
                      xmclMonths: String(intent.months),
                    },
                }
                : {}),
            });
          },
        );
      if (outcome.attempted) result.attempted.push(outcome.orderId);
      if (outcome.outcome === "finalized") {
        result.finalized.push(outcome.orderId);
      }
      if (outcome.outcome === "still_pending") {
        result.stillPending.push(outcome.orderId);
      }
      if (outcome.outcome === "failed") result.failed.push(outcome.orderId);
    }
    return result;
  }

  async receiveWebhook(
    rawBody: string,
    headers: Record<string, string>,
  ): Promise<WaffoWebhookResult> {
    let event: WebhookEvent<WebhookEventData>;
    try {
      event = this.verifier.verify({
        rawBody,
        signature: headers["x-waffo-signature"],
      });
    } catch {
      lodge("webhook_rejected", { reason: "signature" });
      throw new AccountError(
        401,
        "invalid_webhook_signature",
        "The Waffo webhook signature could not be verified.",
      );
    }
    if (
      !event.id || event.storeId !== this.expected.storeId ||
      event.mode !== this.expected.environment
    ) {
      lodge("webhook_rejected", { reason: "envelope" });
      throw new AccountError(422, "invalid_webhook_payload");
    }
    if (event.eventType === WebhookEventType.RefundSucceeded) {
      if (
        !event.data?.orderMerchantExternalId ||
        event.data.refundStatus !== "succeeded"
      ) {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      const refund = refundAmounts(event.data);
      const existingOrder = await this.billing.getOrderInternal(
        event.data.orderMerchantExternalId,
      );
      if (existingOrder?.intent?.kind === "dedicated_service_funding") {
        const result = await this.billing.recordWaffoPoolRefund(
          event.data.orderMerchantExternalId,
          event.id,
          rawBody,
          refund.providerRefunded,
          refund.cashRefunded,
        );
        return { accepted: true, duplicate: result.duplicate };
      }
      const result = await this.billing.recordWaffoRefund(
        event.data.orderMerchantExternalId,
        event.id,
        rawBody,
        refund.providerRefunded,
        refund.cashRefunded,
      );
      return { accepted: true, duplicate: result.duplicate };
    }

    const now = this.expected.now?.() ?? new Date();

    if (event.eventType === WebhookEventType.SubscriptionActivated) {
      if (!event.data?.orderId) {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      if (!this.expected.plus) {
        return {
          accepted: true,
          duplicate: await this.billing.markWebhookDuplicate(event.id, rawBody),
        };
      }
      const localOrder = event.data.orderMerchantExternalId
        ? await this.billing.getOrderInternal(
          event.data.orderMerchantExternalId,
        )
        : undefined;
      const accountId = localOrder?.accountId ??
        (typeof event.data.merchantProvidedBuyerIdentity === "string"
          ? event.data.merchantProvidedBuyerIdentity
          : undefined);
      if (!accountId) {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      const activated = await this.expected.plus.activateFromWaffoSubscription({
        accountId,
        providerOrderId: event.data.orderId,
        providerExternalId: event.data.orderMerchantExternalId,
        webhookEventId: event.id,
        rawBody,
        currentPeriodStart: event.data.currentPeriodStart,
        currentPeriodEnd: event.data.currentPeriodEnd,
        paymentMethod: event.data.paymentMethod,
        paymentLast4: event.data.paymentLast4,
        at: now,
      });
      if (localOrder && activated.subscription) {
        await this.billing.markSubscriptionOrderCompleted(
          localOrder.orderId,
          activated.subscription.subscriptionId,
        );
        if (!activated.duplicate) {
          lodge("entitled", {
            order: localOrder.orderId,
            kind: "plus_subscription",
          });
        }
      }
      return { accepted: true, duplicate: activated.duplicate };
    }

    if (event.eventType === WebhookEventType.SubscriptionPaymentSucceeded) {
      if (!event.data?.orderId) {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      if (!this.expected.plus) {
        return {
          accepted: true,
          duplicate: await this.billing.markWebhookDuplicate(event.id, rawBody),
        };
      }
      const renewed = await this.expected.plus.renewFromWaffoSubscription({
        providerOrderId: event.data.orderId,
        providerExternalId: event.data.orderMerchantExternalId,
        accountId: typeof event.data.merchantProvidedBuyerIdentity === "string"
          ? event.data.merchantProvidedBuyerIdentity
          : undefined,
        webhookEventId: event.id,
        rawBody,
        currentPeriodStart: event.data.currentPeriodStart,
        currentPeriodEnd: event.data.currentPeriodEnd,
        paymentMethod: event.data.paymentMethod,
        paymentLast4: event.data.paymentLast4,
        at: now,
      });
      return { accepted: true, duplicate: renewed.duplicate };
    }

    if (
      event.eventType === WebhookEventType.SubscriptionCanceling ||
      event.eventType === WebhookEventType.SubscriptionUncanceled ||
      event.eventType === WebhookEventType.SubscriptionPastDue ||
      event.eventType === WebhookEventType.SubscriptionCanceled
    ) {
      if (!event.data?.orderId) {
        throw new AccountError(422, "invalid_webhook_payload");
      }
      if (!this.expected.plus) {
        return {
          accepted: true,
          duplicate: await this.billing.markWebhookDuplicate(event.id, rawBody),
        };
      }
      const action =
        event.eventType === WebhookEventType.SubscriptionCanceling
          ? "canceling"
          : event.eventType === WebhookEventType.SubscriptionUncanceled
          ? "uncanceled"
          : event.eventType === WebhookEventType.SubscriptionPastDue
          ? "past_due"
          : "canceled";
      const updated = await this.expected.plus.applyWaffoSubscriptionLifecycle({
        providerOrderId: event.data.orderId,
        providerExternalId: event.data.orderMerchantExternalId,
        accountId: typeof event.data.merchantProvidedBuyerIdentity === "string"
          ? event.data.merchantProvidedBuyerIdentity
          : undefined,
        webhookEventId: event.id,
        rawBody,
        action,
        at: now,
      });
      return { accepted: true, duplicate: updated.duplicate };
    }

    if (event.eventType !== WebhookEventType.OrderCompleted) {
      return {
        accepted: true,
        duplicate: await this.billing.markWebhookDuplicate(event.id, rawBody),
      };
    }
    if (
      !event.data?.orderMerchantExternalId ||
      event.data.paymentStatus !== "succeeded"
    ) {
      lodge("webhook_rejected", { reason: "payment_status" });
      throw new AccountError(422, "invalid_webhook_payload");
    }

    const orderId = event.data.orderMerchantExternalId;
    const paidCash = paymentAmount(
      event.data.currency,
      event.data.subtotal ?? event.data.amount,
    );
    const paidTotal = paymentAmount(event.data.currency, event.data.amount);
    const localOrder = await this.billing.getOrderInternal(orderId);

    const context = {
      order: orderId,
      kind: localOrder?.intent?.kind ?? "wallet_top_up",
    };
    if (
      localOrder?.provider === "waffo" &&
      paidCash.currency === localOrder.amount.currency &&
      paidCash.amountMinor === localOrder.amount.amountMinor &&
      paidTotal.currency === paidCash.currency &&
      paidTotal.amountMinor >= paidCash.amountMinor
    ) lodge("paid", context);
    else lodge("webhook_rejected", { reason: "order_or_amount" });
    if (localOrder?.intent?.kind === "dedicated_service_funding") {
      const poolResult = await this.billing.recordWaffoPoolCredit(
        orderId,
        event.id,
        rawBody,
        paidCash,
        paidTotal,
      );
      if (!poolResult.duplicate) {
        lodge("credited", { ...context, service: poolResult.serviceId });
      }
      if (!poolResult.duplicate && poolResult.accountId) {
        if (this.expected.dedicated && poolResult.serviceId) {
          await this.expected.dedicated.recoverGraceOrPastDue(
            poolResult.accountId,
            now,
            poolResult.serviceId,
          );
        }
        if (this.expected.recoverPaymentDue) {
          await this.expected.recoverPaymentDue(
            poolResult.accountId,
            now,
            poolResult.serviceId,
          );
        }
      }
      return { accepted: true, duplicate: poolResult.duplicate };
    }

    const result = await this.billing.recordWaffoCredit(
      orderId,
      event.id,
      rawBody,
      paidCash,
      paidTotal,
    );

    if (!result.duplicate) lodge("credited", context);
    if (!result.duplicate && result.accountId && localOrder?.intent) {
      if (localOrder.intent.kind === "plus_pass" && this.expected.plus) {
        try {
          await this.expected.plus.fulfillDirectPass({
            orderId,
            accountId: result.accountId,
            months: localOrder.intent.months,
            at: now,
          });
          lodge("entitled", context);
        } catch (error) {
          lodge("entitlement_failed", context);
          await this.billing.setOrderFulfillment(orderId, {
            status: "failed",
            fulfilledAt: now.toISOString(),
            errorCode: error instanceof AccountError
              ? error.code
              : "plus_pass_fulfillment_failed",
          });
        }
      } else if (
        localOrder.intent.kind === "dedicated_starter_pack" &&
        this.expected.dedicated
      ) {
        const fulfilled = await this.expected.dedicated.fulfillStarterPack({
          orderId,
          accountId: result.accountId,
          offerId: localOrder.intent.offerId,
          offerVersion: localOrder.intent.offerVersion,
          name: localOrder.intent.name,
          subdomain: localOrder.intent.subdomain,
        });
        await this.billing.setOrderFulfillment(
          orderId,
          fulfilled.status === "fulfilled"
            ? {
              status: "fulfilled",
              fulfilledAt: now.toISOString(),
              serviceId: fulfilled.serviceId,
            }
            : {
              status: "failed",
              fulfilledAt: now.toISOString(),
              errorCode: fulfilled.errorCode,
            },
        );
        if (fulfilled.status === "fulfilled") {
          lodge("entitled", { ...context, service: fulfilled.serviceId });
        } else lodge("entitlement_failed", context);
      }
    }

    if (result.accountId) {
      if (this.expected.dedicated) {
        await this.expected.dedicated.recoverGraceOrPastDue(
          result.accountId,
          now,
        );
      }
      if (this.expected.recoverPaymentDue) {
        await this.expected.recoverPaymentDue(result.accountId, now);
      }
    }
    return { accepted: true, duplicate: result.duplicate };
  }
}

export class FakeWaffoProvider implements WaffoCheckoutProvider {
  readonly createCalls: Array<WaffoCheckoutInput> = [];
  readonly cancelCalls: string[] = [];
  readonly reactivateCalls: Array<{
    buyerIdentity: string;
    providerOrderId: string;
  }> = [];
  private failedOnce = false;

  constructor(
    private readonly options: {
      failCreate?: boolean;
      failCreateOnce?: boolean;
      subscriptionConfigured?: boolean;
    } = {},
  ) {}

  async isSubscriptionConfigured() {
    return this.options.subscriptionConfigured ?? true;
  }

  async createCheckout(input: WaffoCheckoutInput) {
    this.createCalls.push(structuredClone(input));
    if (
      this.options.failCreate ||
      (this.options.failCreateOnce && !this.failedOnce)
    ) {
      this.failedOnce = true;
      throw new AccountError(503, "waffo_provider_unavailable");
    }
    return {
      providerOrderId: `cs_${input.orderId}`,
      approvalUrl: `https://checkout.waffo.invalid/${input.orderId}`,
    };
  }

  async cancelSubscription(providerOrderId: string) {
    this.cancelCalls.push(providerOrderId);
    return { orderId: providerOrderId, status: "canceling" };
  }

  async reactivateSubscription(input: {
    buyerIdentity: string;
    providerOrderId: string;
  }) {
    this.reactivateCalls.push(structuredClone(input));
    return { orderId: input.providerOrderId, status: "active" };
  }
}

export class FakeWaffoWebhookVerifier implements WaffoWebhookVerifier {
  readonly verifiedInputs: Array<{ rawBody: string; signature?: string }> = [];

  constructor(
    private readonly resolve: (
      input: { rawBody: string; signature?: string },
    ) => WebhookEvent<WebhookEventData> = ({ rawBody }) =>
      JSON.parse(rawBody) as WebhookEvent<WebhookEventData>,
  ) {}

  verify(input: { rawBody: string; signature?: string }) {
    this.verifiedInputs.push(structuredClone(input));
    return this.resolve(input);
  }
}
