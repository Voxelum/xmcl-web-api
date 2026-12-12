import { AccountError, randomId } from "./account.ts";
import { requirePositiveSafeInteger, stableFingerprint } from "./billing.ts";
import type {
  BillingState,
  BillingStore,
  LedgerEntry,
  Money,
} from "./ledger.ts";
import type { DedicatedV1ServiceRecord } from "./dedicatedRentalV1.ts";

interface LegacySharedHostingSubscription {
  subscriptionId: string;
  accountId: string;
  status: string;
  currentPeriodStartedAt: string;
  currentPeriodEndsAt: string;
}

export const DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD = 10;
export const DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD = 10;

function parseNonNegativeIntegerEnv(
  raw: string | undefined,
  fallback: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!/^[0-9]+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function resolveDedicatedAiEscalationsPerPeriod(
  config?: { AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD?: string },
): number {
  return parseNonNegativeIntegerEnv(
    config?.AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD,
    DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
  );
}

export function resolvePlusAiEscalationsPerPeriod(
  config?: {
    AI_PLUS_FREE_ESCALATIONS_PER_PERIOD?: string;
    AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD?: string;
  },
): number {
  const fallback = resolveDedicatedAiEscalationsPerPeriod(config);
  return parseNonNegativeIntegerEnv(
    config?.AI_PLUS_FREE_ESCALATIONS_PER_PERIOD,
    fallback,
  );
}

export const XMCL_PLUS_OFFER = {
  offerId: "xmcl-plus",
  displayName: "XMCL Together Home",
  monthlyPriceMinor: 299,
  aiUnitsPerPeriod: 0,
  aiEscalationsPerPeriod: DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD,
  turnEgressBytesPerPeriod: 20_000_000_000,
  serverAiUnitsPerPeriod: 200_000,
  dedicatedAiEscalationsPerPeriod: DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
} as const;

export type XmclPlusSubscriptionStatus =
  | "active"
  | "payment_due"
  | "cancelled";

export interface XmclPlusSubscription {
  subscriptionId: string;
  accountId: string;
  status: XmclPlusSubscriptionStatus;
  currentPeriodStartedAt: string;
  currentPeriodEndsAt: string;
  createdAt: string;
  updatedAt: string;
  cancelAtPeriodEnd?: true;
}

export type PublicXmclPlusOffer = Omit<
  typeof XMCL_PLUS_OFFER,
  "aiEscalationsPerPeriod" | "dedicatedAiEscalationsPerPeriod"
> & {
  aiEscalationsPerPeriod: number;
  dedicatedAiEscalationsPerPeriod: number;
  currency: string;
  monthlyPrice: Money;
};

export interface XmclPlusAllowanceSource {
  source: "plus" | "shared_hosting" | "dedicated_rental";
  referenceId: string;
  aiUnits: number;
  aiEscalations?: number;
  turnEgressBytes: number;
  periodStartedAt: string;
  periodEndsAt: string;
}

export function allowanceSourceKey(source: XmclPlusAllowanceSource): string {
  return [
    source.source,
    source.referenceId,
    source.periodStartedAt,
  ].join(":");
}

export interface XmclPlusAllowances {
  sources: XmclPlusAllowanceSource[];
  aiUnits: {
    included: number;
    consumed: number;
    remaining: number;
    meteringStatus: "active";
  };
  aiEscalations: {
    included: number;
    consumed: number;
    remaining: number;
    perServicePerPeriod: number;
    perPlusPerPeriod: number;
    meteringStatus: "active";
  };
  turnEgressBytes: {
    included: number;
    consumed: number;
    remaining: number;
    meteringStatus: "not_configured" | "active";
  };
}

export interface XmclPlusServiceOptions {
  currency?: string;
  now?: () => Date;
  createId?: (prefix: string) => string;
  dedicatedAiEscalationsPerPeriod?: number;
  plusAiEscalationsPerPeriod?: number;
}

function addCalendarMonth(value: Date): Date {
  const next = new Date(value);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastDay = new Date(
    Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
  ).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  return next;
}

function scope(accountId: string, operation: string, key: string) {
  return `${accountId}:${operation}:${key}`;
}

export class XmclPlusService {
  private readonly currency: string;
  private readonly now: () => Date;
  private readonly createId: (prefix: string) => string;
  private readonly dedicatedAiEscalationsPerPeriod: number;
  private readonly plusAiEscalationsPerPeriod: number;

  constructor(
    private readonly store: BillingStore,
    options: XmclPlusServiceOptions = {},
  ) {
    this.currency = options.currency ?? "USD";
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomId;
    this.dedicatedAiEscalationsPerPeriod =
      options.dedicatedAiEscalationsPerPeriod ??
        DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD;
    this.plusAiEscalationsPerPeriod = options.plusAiEscalationsPerPeriod ??
      DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD;
  }

  offer(): PublicXmclPlusOffer {
    return {
      ...XMCL_PLUS_OFFER,
      aiEscalationsPerPeriod: this.plusAiEscalationsPerPeriod,
      dedicatedAiEscalationsPerPeriod: this.dedicatedAiEscalationsPerPeriod,
      currency: this.currency,
      monthlyPrice: {
        currency: this.currency,
        amountMinor: XMCL_PLUS_OFFER.monthlyPriceMinor,
      },
    };
  }

  async status(accountId: string): Promise<XmclPlusSubscription | null> {
    return await this.store.read((state) =>
      [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .filter((value) => value.accountId === accountId)
        .sort((left, right) =>
          right.createdAt.localeCompare(left.createdAt)
        )[0] ??
        null
    );
  }

  async allowances(accountId: string): Promise<XmclPlusAllowances> {
    return await this.store.read((state) => {
      const sources: XmclPlusAllowanceSource[] = [];
      const now = this.now().getTime();
      const plus = [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .find((value) =>
          value.accountId === accountId && value.status === "active" &&
          Date.parse(value.currentPeriodStartedAt) <= now &&
          Date.parse(value.currentPeriodEndsAt) > now
        );
      if (plus) {
        sources.push({
          source: "plus",
          referenceId: plus.subscriptionId,
          aiUnits: 0,
          aiEscalations: this.plusAiEscalationsPerPeriod,
          turnEgressBytes: XMCL_PLUS_OFFER.turnEgressBytesPerPeriod,
          periodStartedAt: plus.currentPeriodStartedAt,
          periodEndsAt: plus.currentPeriodEndsAt,
        });
      }
      const hosting = [...state.sharedHostingSubscriptions.values()]
        .map((value) => value as LegacySharedHostingSubscription)
        .filter((value) =>
          value.accountId === accountId && value.status === "active" &&
          Date.parse(value.currentPeriodStartedAt) <= now &&
          Date.parse(value.currentPeriodEndsAt) > now
        );
      for (const subscription of hosting) {
        sources.push({
          source: "shared_hosting",
          referenceId: subscription.subscriptionId,
          aiUnits: XMCL_PLUS_OFFER.serverAiUnitsPerPeriod,
          aiEscalations: 0,
          turnEgressBytes: 0,
          periodStartedAt: subscription.currentPeriodStartedAt,
          periodEndsAt: subscription.currentPeriodEndsAt,
        });
      }
      const dedicated = [...state.dedicatedV1Services.values()]
        .map((value) => value as DedicatedV1ServiceRecord)
        .filter((value) =>
          value.accountId === accountId && value.status === "active" &&
          Date.parse(value.currentPeriodStartedAt) <= now &&
          Date.parse(value.currentPeriodEndsAt) > now
        );
      for (const service of dedicated) {
        sources.push({
          source: "dedicated_rental",
          referenceId: service.serviceId,
          aiUnits: 0,
          aiEscalations: this.dedicatedAiEscalationsPerPeriod,
          turnEgressBytes: 0,
          periodStartedAt: service.currentPeriodStartedAt,
          periodEndsAt: service.currentPeriodEndsAt,
        });
      }
      const aiIncluded = sources.reduce((sum, value) => sum + value.aiUnits, 0);
      const aiEscalationsIncluded = sources.reduce(
        (sum, value) => sum + (value.aiEscalations ?? 0),
        0,
      );
      const turnIncluded = sources.reduce(
        (sum, value) => sum + value.turnEgressBytes,
        0,
      );
      const aiConsumed = sources.reduce(
        (sum, value) =>
          sum +
          (state.allowanceUsage.get(allowanceSourceKey(value))?.aiUnits ?? 0),
        0,
      );
      const aiEscalationsConsumed = sources.reduce(
        (sum, value) =>
          sum +
          (state.allowanceUsage.get(allowanceSourceKey(value))?.aiEscalations ??
            0),
        0,
      );
      const turnConsumed = sources.reduce(
        (sum, value) =>
          sum +
          (state.allowanceUsage.get(allowanceSourceKey(value))
            ?.turnEgressBytes ?? 0),
        0,
      );
      return {
        sources,
        aiUnits: {
          included: aiIncluded,
          consumed: aiConsumed,
          remaining: Math.max(0, aiIncluded - aiConsumed),
          meteringStatus: "active",
        },
        aiEscalations: {
          included: aiEscalationsIncluded,
          consumed: aiEscalationsConsumed,
          remaining: Math.max(0, aiEscalationsIncluded - aiEscalationsConsumed),
          perServicePerPeriod: this.dedicatedAiEscalationsPerPeriod,
          perPlusPerPeriod: this.plusAiEscalationsPerPeriod,
          meteringStatus: "active",
        },
        turnEgressBytes: {
          included: turnIncluded,
          consumed: turnConsumed,
          remaining: Math.max(0, turnIncluded - turnConsumed),
          meteringStatus: state.turnMeteringEnabled
            ? "active"
            : "not_configured",
        },
      };
    });
  }

  async subscribe(input: {
    accountId: string;
    idempotencyKey: string;
  }): Promise<XmclPlusSubscription> {
    if (!input.accountId || !input.idempotencyKey) {
      throw new AccountError(422, "invalid_plus_subscription");
    }
    const fingerprint = stableFingerprint({ offerId: XMCL_PLUS_OFFER.offerId });
    return await this.store.transaction((state) => {
      const idempotencyScope = scope(
        input.accountId,
        "plus_subscribe",
        input.idempotencyKey,
      );
      const replay = state.idempotencies.get(idempotencyScope);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return replay.response as XmclPlusSubscription;
      }
      const existing = [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .find((value) =>
          value.accountId === input.accountId &&
          (value.status === "active" || value.status === "payment_due")
        );
      if (existing) throw new AccountError(409, "plus_subscription_exists");

      const now = this.now();
      const subscription: XmclPlusSubscription = {
        subscriptionId: this.createId("plus"),
        accountId: input.accountId,
        status: "active",
        currentPeriodStartedAt: now.toISOString(),
        currentPeriodEndsAt: addCalendarMonth(now).toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      this.charge(state, subscription);
      state.plusSubscriptions.set(subscription.subscriptionId, subscription);
      state.idempotencies.set(idempotencyScope, {
        fingerprint,
        response: subscription,
      });
      return subscription;
    });
  }

  async cancel(
    accountId: string,
    idempotencyKey: string,
  ): Promise<XmclPlusSubscription> {
    if (!accountId || !idempotencyKey) {
      throw new AccountError(422, "invalid_plus_subscription");
    }
    const fingerprint = stableFingerprint({ offerId: XMCL_PLUS_OFFER.offerId });
    return await this.store.transaction((state) => {
      const idempotencyScope = scope(
        accountId,
        "plus_cancel",
        idempotencyKey,
      );
      const replay = state.idempotencies.get(idempotencyScope);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return replay.response as XmclPlusSubscription;
      }
      const subscription = [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .find((value) =>
          value.accountId === accountId && value.status !== "cancelled"
        );
      if (!subscription) {
        throw new AccountError(404, "plus_subscription_not_found");
      }
      subscription.cancelAtPeriodEnd = true;
      subscription.updatedAt = this.now().toISOString();
      state.plusSubscriptions.set(subscription.subscriptionId, subscription);
      state.idempotencies.set(idempotencyScope, {
        fingerprint,
        response: subscription,
      });
      return subscription;
    });
  }

  async renewDue(at = this.now()) {
    const ids = await this.store.read((state) =>
      [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .filter((value) =>
          value.status === "active" &&
          Date.parse(value.currentPeriodEndsAt) <= at.getTime()
        )
        .map((value) => value.subscriptionId)
    );
    const result = {
      renewed: [] as string[],
      paymentDue: [] as string[],
      cancelled: [] as string[],
    };
    for (const id of ids) {
      const outcome = await this.renew(id, at);
      result[outcome].push(id);
    }
    return result;
  }

  async recoverPaymentDue(accountId: string, at = this.now()) {
    return await this.store.transaction((state) => {
      const subscription = [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .find((value) =>
          value.accountId === accountId && value.status === "payment_due"
        );
      if (!subscription) return [] as string[];
      if (subscription.cancelAtPeriodEnd) {
        subscription.status = "cancelled";
        subscription.updatedAt = at.toISOString();
        return [];
      }
      const balance = state.balances.get(accountId) ?? {
        availableMinor: 0,
        reservedMinor: 0,
      };
      if (balance.availableMinor < XMCL_PLUS_OFFER.monthlyPriceMinor) return [];
      subscription.currentPeriodStartedAt = at.toISOString();
      subscription.currentPeriodEndsAt = addCalendarMonth(at).toISOString();
      subscription.status = "active";
      subscription.updatedAt = at.toISOString();
      this.charge(state, subscription);
      return [subscription.subscriptionId];
    });
  }

  private async renew(
    subscriptionId: string,
    at: Date,
  ): Promise<"renewed" | "paymentDue" | "cancelled"> {
    return await this.store.transaction((state) => {
      const subscription = state.plusSubscriptions.get(
        subscriptionId,
      ) as XmclPlusSubscription | undefined;
      if (
        !subscription || subscription.status !== "active" ||
        Date.parse(subscription.currentPeriodEndsAt) > at.getTime()
      ) return "cancelled";
      if (subscription.cancelAtPeriodEnd) {
        subscription.status = "cancelled";
        subscription.updatedAt = at.toISOString();
        return "cancelled";
      }
      const balance = state.balances.get(subscription.accountId) ?? {
        availableMinor: 0,
        reservedMinor: 0,
      };
      if (balance.availableMinor < XMCL_PLUS_OFFER.monthlyPriceMinor) {
        subscription.status = "payment_due";
        subscription.updatedAt = at.toISOString();
        return "paymentDue";
      }
      subscription.currentPeriodStartedAt = subscription.currentPeriodEndsAt;
      subscription.currentPeriodEndsAt = addCalendarMonth(
        new Date(subscription.currentPeriodEndsAt),
      ).toISOString();
      subscription.updatedAt = at.toISOString();
      this.charge(state, subscription);
      return "renewed";
    });
  }

  private charge(state: BillingState, subscription: XmclPlusSubscription) {
    requirePositiveSafeInteger(XMCL_PLUS_OFFER.monthlyPriceMinor);
    const balance = state.balances.get(subscription.accountId) ?? {
      availableMinor: 0,
      reservedMinor: 0,
    };
    if (balance.availableMinor < XMCL_PLUS_OFFER.monthlyPriceMinor) {
      throw new AccountError(422, "insufficient_balance");
    }
    balance.availableMinor -= XMCL_PLUS_OFFER.monthlyPriceMinor;
    state.balances.set(subscription.accountId, balance);
    const entry: LedgerEntry = {
      ledgerEntryId: this.createId("ledger"),
      accountId: subscription.accountId,
      kind: "plus_base_fee",
      amount: {
        currency: this.currency,
        amountMinor: XMCL_PLUS_OFFER.monthlyPriceMinor,
      },
      occurredAt: this.now().toISOString(),
      referenceId:
        `subscription:${subscription.subscriptionId}:${subscription.currentPeriodStartedAt}`,
    };
    state.ledger.push(entry);
  }
}
