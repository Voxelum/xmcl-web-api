import { randomId } from "./account.ts";
import { requirePositiveSafeInteger, stableFingerprint } from "./billing.ts";
import type {
  AiAllowanceReservation,
  BillingState,
  BillingStore,
} from "./ledger.ts";
import type { DedicatedV1ServiceRecord } from "./dedicatedRentalV1.ts";
import {
  DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD,
  DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD,
  XMCL_PLUS_OFFER,
  allowanceSourceKey,
  type XmclPlusAllowanceSource,
  type XmclPlusSubscription,
} from "./xmclPlus.ts";

interface LegacySharedHostingSubscription {
  subscriptionId: string;
  accountId: string;
  status: string;
  currentPeriodStartedAt: string;
  currentPeriodEndsAt: string;
}

export const AI_USAGE_FORMULA_VERSION = 1;
export const DEFAULT_AI_ESCALATION_MAX_TURNS = 60;
export const DEFAULT_AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS = 5;
const ESCALATION_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;

export interface OpenAiTokenUsage {
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
}

export interface AiAllowanceSettlement {
  authorizationId: string;
  usageId: string;
  weightedUnits: number;
}

export interface AiCashSettlement {
  authorizationId: string;
  usageId: string;
  weightedUnits: number;
  chargedMinor: number;
}

export type AiEscalationReserveResult =
  | {
    ok: true;
    mode: "escalation_included" | "escalation_continuation";
    escalationId: string;
    sourceKey?: string;
    turns: number;
  }
  | {
    ok: true;
    mode: "payg";
    escalationId: string;
    reservedMinor: number;
    turns: number;
  }
  | {
    ok: false;
    reason:
      | "no_escalation_entitlement"
      | "escalation_turn_limit_exceeded"
      | "insufficient_balance";
  };

export interface AllowanceMeterOptions {
  now?: () => Date;
  currency?: string;
  dedicatedAiEscalationsPerPeriod?: number;
  plusAiEscalationsPerPeriod?: number;
  escalationMaxTurns?: number;
  deepSeekOverageMinorPer100kUnits?: number;
}

function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[0-9]+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function resolveAiEscalationMaxTurns(
  config?: { AI_ESCALATION_MAX_TURNS?: string },
): number {
  return parsePositiveIntEnv(
    config?.AI_ESCALATION_MAX_TURNS,
    DEFAULT_AI_ESCALATION_MAX_TURNS,
  );
}

export function resolveDeepSeekOverageMinorPer100kUnits(
  config?: { AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS?: string },
): number {
  return parsePositiveIntEnv(
    config?.AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS,
    DEFAULT_AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS,
  );
}

export function computeDeepSeekOverageMinor(
  usage: OpenAiTokenUsage,
  rateMinorPer100kUnits = DEFAULT_AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS,
): number {
  const units = weightedAiUnits(usage, 1);
  if (
    !Number.isSafeInteger(rateMinorPer100kUnits) || rateMinorPer100kUnits <= 0
  ) {
    throw new Error("Invalid DeepSeek overage rate");
  }
  return Math.max(1, Math.ceil((units * rateMinorPer100kUnits) / 100_000));
}

export function estimateDeepSeekOverageMaxMinor(
  maximumUnits: number,
  rateMinorPer100kUnits = DEFAULT_AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS,
): number {
  requirePositiveSafeInteger(maximumUnits, "invalid_ai_reservation");
  if (
    !Number.isSafeInteger(rateMinorPer100kUnits) || rateMinorPer100kUnits <= 0
  ) {
    throw new Error("Invalid DeepSeek overage rate");
  }
  return Math.max(
    1,
    Math.ceil((maximumUnits * rateMinorPer100kUnits) / 100_000),
  );
}

function activeSources(
  state: BillingState,
  accountId: string,
  now: number,
  plusEscalationsPerPeriod: number,
  dedicatedEscalationsPerPeriod: number,
): XmclPlusAllowanceSource[] {
  const sources: XmclPlusAllowanceSource[] = [];
  for (
    const subscription of state.plusSubscriptions.values() as Iterable<
      XmclPlusSubscription
    >
  ) {
    if (
      subscription.accountId === accountId &&
      subscription.status === "active" &&
      Date.parse(subscription.currentPeriodStartedAt) <= now &&
      Date.parse(subscription.currentPeriodEndsAt) > now
    ) {
      sources.push({
        source: "plus",
        referenceId: subscription.subscriptionId,
        aiUnits: 0,
        aiEscalations: plusEscalationsPerPeriod,
        turnEgressBytes: XMCL_PLUS_OFFER.turnEgressBytesPerPeriod,
        periodStartedAt: subscription.currentPeriodStartedAt,
        periodEndsAt: subscription.currentPeriodEndsAt,
      });
    }
  }
  for (
    const subscription of state.sharedHostingSubscriptions.values() as Iterable<
      LegacySharedHostingSubscription
    >
  ) {
    if (
      subscription.accountId === accountId &&
      subscription.status === "active" &&
      Date.parse(subscription.currentPeriodStartedAt) <= now &&
      Date.parse(subscription.currentPeriodEndsAt) > now
    ) {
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
  }
  for (
    const service of state.dedicatedV1Services.values() as Iterable<
      DedicatedV1ServiceRecord
    >
  ) {
    if (
      service.accountId === accountId &&
      service.status === "active" &&
      Date.parse(service.currentPeriodStartedAt) <= now &&
      Date.parse(service.currentPeriodEndsAt) > now
    ) {
      sources.push({
        source: "dedicated_rental",
        referenceId: service.serviceId,
        aiUnits: 0,
        aiEscalations: dedicatedEscalationsPerPeriod,
        turnEgressBytes: 0,
        periodStartedAt: service.currentPeriodStartedAt,
        periodEndsAt: service.currentPeriodEndsAt,
      });
    }
  }
  return sources.sort((left, right) =>
    left.periodEndsAt.localeCompare(right.periodEndsAt) ||
    left.referenceId.localeCompare(right.referenceId)
  );
}

function reservedBySource(state: BillingState): Map<string, number> {
  const reserved = new Map<string, number>();
  for (const reservation of state.aiAllowanceReservations.values()) {
    for (const allocation of reservation.allocations) {
      reserved.set(
        allocation.sourceKey,
        (reserved.get(allocation.sourceKey) ?? 0) + allocation.units,
      );
    }
  }
  return reserved;
}

/**
 * Per-model cost multiplier relative to the baseline unit (DeepSeek V4 Flash ≈ $0.14/1M input).
 * Keeps the legacy unit-based allowance bounded under ~$0.30 provider cost even on flagship models.
 */
export function aiModelUnitMultiplier(
  provider?: string,
  model?: string,
): number {
  const normalizedProvider = provider?.trim().toLowerCase();
  const normalizedModel = model?.trim().toLowerCase();
  if (normalizedProvider === "agnes") return 1;
  if (normalizedModel?.includes("m4")) return 6;
  if (normalizedModel?.includes("m3.1-flash")) return 1;
  if (normalizedModel?.includes("m3")) return 2;
  if (normalizedProvider === "cloudflare") return 6;
  return 1;
}

export function weightedAiUnits(
  usage: OpenAiTokenUsage,
  multiplier = 1,
): number {
  for (const value of Object.values(usage)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid AI token usage");
    }
  }
  if (usage.cachedPromptTokens > usage.promptTokens) {
    throw new Error("Cached prompt tokens exceed total prompt tokens");
  }
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw new Error("Invalid AI model multiplier");
  }
  const baseUnits = usage.promptTokens - usage.cachedPromptTokens +
    Math.ceil(usage.cachedPromptTokens * 0.1) +
    usage.completionTokens * 4;
  const units = Math.ceil(baseUnits * multiplier);
  if (!Number.isSafeInteger(units)) {
    throw new Error("AI token usage exceeds the supported range");
  }
  return units;
}

function pruneStaleCashReservations(state: BillingState, nowMs: number): void {
  const staleBefore = nowMs - 60 * 60 * 1_000;
  for (const [id, reservation] of state.aiCashReservations) {
    if (Date.parse(reservation.createdAt) < staleBefore) {
      const balance = state.balances.get(reservation.accountId);
      if (balance) {
        const releasable = Math.min(
          balance.reservedMinor,
          reservation.reservedMinor,
        );
        balance.reservedMinor -= releasable;
        balance.availableMinor += releasable;
      }
      state.aiCashReservations.delete(id);
    }
  }
}

export class AllowanceMeter {
  private readonly now: () => Date;
  private readonly currency: string;
  private readonly dedicatedAiEscalationsPerPeriod: number;
  private readonly plusAiEscalationsPerPeriod: number;
  private readonly escalationMaxTurns: number;
  private readonly deepSeekOverageMinorPer100kUnits: number;

  constructor(
    private readonly store: BillingStore,
    nowOrOptions: (() => Date) | AllowanceMeterOptions = () => new Date(),
  ) {
    const options: AllowanceMeterOptions = typeof nowOrOptions === "function"
      ? { now: nowOrOptions }
      : nowOrOptions;
    this.now = options.now ?? (() => new Date());
    this.currency = options.currency ?? "USD";
    this.dedicatedAiEscalationsPerPeriod =
      options.dedicatedAiEscalationsPerPeriod ??
        DEFAULT_DEDICATED_AI_ESCALATIONS_PER_PERIOD;
    this.plusAiEscalationsPerPeriod = options.plusAiEscalationsPerPeriod ??
      DEFAULT_PLUS_AI_ESCALATIONS_PER_PERIOD;
    this.escalationMaxTurns = options.escalationMaxTurns ??
      DEFAULT_AI_ESCALATION_MAX_TURNS;
    this.deepSeekOverageMinorPer100kUnits =
      options.deepSeekOverageMinorPer100kUnits ??
        DEFAULT_AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS;
  }

  async reserveAi(
    accountId: string,
    authorizationId: string,
    maximumUnits: number,
  ): Promise<boolean> {
    requirePositiveSafeInteger(maximumUnits, "invalid_ai_reservation");
    return await this.store.transaction((state) => {
      const nowMs = this.now().getTime();
      const staleBefore = nowMs - 60 * 60 * 1_000;
      for (const [id, reservation] of state.aiAllowanceReservations) {
        if (Date.parse(reservation.createdAt) < staleBefore) {
          state.aiAllowanceReservations.delete(id);
        }
      }
      const existing = state.aiAllowanceReservations.get(authorizationId);
      if (existing) {
        return existing.accountId === accountId &&
          existing.maximumUnits === maximumUnits;
      }
      const reserved = reservedBySource(state);
      const allocations: AiAllowanceReservation["allocations"] = [];
      let needed = maximumUnits;
      for (
        const source of activeSources(
          state,
          accountId,
          nowMs,
          this.plusAiEscalationsPerPeriod,
          this.dedicatedAiEscalationsPerPeriod,
        )
      ) {
        if (source.aiUnits <= 0) continue;
        const key = allowanceSourceKey(source);
        const consumed = state.allowanceUsage.get(key)?.aiUnits ?? 0;
        const available = Math.max(
          0,
          source.aiUnits - consumed - (reserved.get(key) ?? 0),
        );
        const units = Math.min(available, needed);
        if (units > 0) allocations.push({ sourceKey: key, units });
        needed -= units;
        if (needed === 0) break;
      }
      if (needed > 0) return false;
      state.aiAllowanceReservations.set(authorizationId, {
        authorizationId,
        accountId,
        allocations,
        maximumUnits,
        createdAt: this.now().toISOString(),
      });
      return true;
    });
  }

  async releaseAi(authorizationId: string): Promise<void> {
    await this.store.transaction((state) => {
      state.aiAllowanceReservations.delete(authorizationId);
    });
  }

  async settleAi(
    authorizationId: string,
    usageId: string,
    usage: OpenAiTokenUsage,
    multiplier = 1,
  ): Promise<AiAllowanceSettlement> {
    const weightedUnits = weightedAiUnits(usage, multiplier);
    const fingerprint = stableFingerprint({
      authorizationId,
      usage,
      multiplier,
      formulaVersion: AI_USAGE_FORMULA_VERSION,
    });
    return await this.store.transaction((state) => {
      const idempotencyKey = `ai-usage:${usageId}`;
      const replay = state.idempotencies.get(idempotencyKey);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new Error("Conflicting AI usage event");
        }
        return replay.response as AiAllowanceSettlement;
      }
      const reservation = state.aiAllowanceReservations.get(authorizationId);
      if (!reservation) throw new Error("AI allowance reservation is missing");
      const billedUnits = Math.min(weightedUnits, reservation.maximumUnits);
      let remaining = billedUnits;
      for (const allocation of reservation.allocations) {
        const units = Math.min(allocation.units, remaining);
        if (units === 0) continue;
        const current = state.allowanceUsage.get(allocation.sourceKey) ?? {
          aiUnits: 0,
          turnEgressBytes: 0,
        };
        current.aiUnits += units;
        state.allowanceUsage.set(allocation.sourceKey, current);
        remaining -= units;
      }
      if (remaining !== 0) throw new Error("AI reservation is incomplete");
      state.aiAllowanceReservations.delete(authorizationId);
      const result = { authorizationId, usageId, weightedUnits: billedUnits };
      state.idempotencies.set(idempotencyKey, {
        fingerprint,
        response: result,
      });
      return result;
    });
  }

  /**
   * Reserves an AI troubleshooting escalation turn for accounts with an active
   * Together Home (`plus`) or Dedicated Server (`dedicated_rental`) plan:
   * - Continuing an active `included` escalation session (same `escalationId`,
   *   within 24h and within billing period) consumes 0 additional escalations.
   * - Starting a new `escalationId` consumes 1 free escalation if quota remains.
   * - Once free escalations are exhausted (or continuing a `payg` session),
   *   reserves conservative DeepSeek PAYG cash from `availableMinor`.
   */
  async reserveEscalationOrPayg(
    accountId: string,
    authorizationId: string,
    escalationId: string,
    maximumUnits: number,
  ): Promise<AiEscalationReserveResult> {
    requirePositiveSafeInteger(maximumUnits, "invalid_ai_reservation");
    return await this.store.transaction((state) => {
      const now = this.now();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      pruneStaleCashReservations(state, nowMs);

      const escalationSources = activeSources(
        state,
        accountId,
        nowMs,
        this.plusAiEscalationsPerPeriod,
        this.dedicatedAiEscalationsPerPeriod,
      ).filter((source) =>
        source.source === "plus" || source.source === "dedicated_rental"
      );

      if (escalationSources.length === 0) {
        return { ok: false, reason: "no_escalation_entitlement" };
      }

      const sessionKey = `${accountId}:${escalationId}`;
      const existingSession = state.aiEscalations.get(sessionKey);
      const sessionActive = existingSession !== undefined &&
        nowMs - Date.parse(existingSession.createdAt) <
          ESCALATION_SESSION_TTL_MS &&
        (!existingSession.periodEndsAt ||
          Date.parse(existingSession.periodEndsAt) > nowMs);

      if (sessionActive && existingSession.mode === "included") {
        if (existingSession.turns >= this.escalationMaxTurns) {
          return { ok: false, reason: "escalation_turn_limit_exceeded" };
        }
        existingSession.turns += 1;
        existingSession.lastUsedAt = nowIso;
        state.aiEscalations.set(sessionKey, existingSession);
        return {
          ok: true,
          mode: "escalation_continuation",
          escalationId,
          sourceKey: existingSession.sourceKey,
          turns: existingSession.turns,
        };
      }

      if (!sessionActive) {
        for (const source of escalationSources) {
          const limit = source.aiEscalations ?? 0;
          if (limit <= 0) continue;
          const sourceKey = allowanceSourceKey(source);
          const usage = state.allowanceUsage.get(sourceKey) ?? {
            aiUnits: 0,
            turnEgressBytes: 0,
            aiEscalations: 0,
          };
          const consumed = usage.aiEscalations ?? 0;
          if (consumed < limit) {
            usage.aiEscalations = consumed + 1;
            state.allowanceUsage.set(sourceKey, usage);
            state.aiEscalations.set(sessionKey, {
              escalationId,
              accountId,
              sourceKey,
              mode: "included",
              turns: 1,
              createdAt: nowIso,
              lastUsedAt: nowIso,
              periodEndsAt: source.periodEndsAt,
            });
            return {
              ok: true,
              mode: "escalation_included",
              escalationId,
              sourceKey,
              turns: 1,
            };
          }
        }
      }

      // Free monthly escalations exhausted (or continuing a PAYG escalation):
      // reserve DeepSeek PAYG cash from balance.
      const nextTurns = sessionActive ? existingSession.turns + 1 : 1;
      if (nextTurns > this.escalationMaxTurns) {
        return { ok: false, reason: "escalation_turn_limit_exceeded" };
      }

      const maxChargeMinor = estimateDeepSeekOverageMaxMinor(
        maximumUnits,
        this.deepSeekOverageMinorPer100kUnits,
      );
      const balance = state.balances.get(accountId);
      if (!balance || balance.availableMinor < maxChargeMinor) {
        return { ok: false, reason: "insufficient_balance" };
      }

      balance.availableMinor -= maxChargeMinor;
      balance.reservedMinor += maxChargeMinor;
      state.aiCashReservations.set(authorizationId, {
        authorizationId,
        accountId,
        reservedMinor: maxChargeMinor,
        escalationId,
        createdAt: nowIso,
      });

      if (sessionActive) {
        existingSession.turns = nextTurns;
        existingSession.lastUsedAt = nowIso;
        state.aiEscalations.set(sessionKey, existingSession);
      } else {
        state.aiEscalations.set(sessionKey, {
          escalationId,
          accountId,
          mode: "payg",
          turns: 1,
          createdAt: nowIso,
          lastUsedAt: nowIso,
          periodEndsAt: escalationSources[0]?.periodEndsAt,
        });
      }

      return {
        ok: true,
        mode: "payg",
        escalationId,
        reservedMinor: maxChargeMinor,
        turns: nextTurns,
      };
    });
  }

  async releaseAiCash(authorizationId: string): Promise<void> {
    await this.store.transaction((state) => {
      const reservation = state.aiCashReservations.get(authorizationId);
      if (!reservation) return;
      const balance = state.balances.get(reservation.accountId);
      if (balance) {
        const releasable = Math.min(
          balance.reservedMinor,
          reservation.reservedMinor,
        );
        balance.reservedMinor -= releasable;
        balance.availableMinor += releasable;
      }
      state.aiCashReservations.delete(authorizationId);
    });
  }

  async settleAiCash(
    authorizationId: string,
    usageId: string,
    usage: OpenAiTokenUsage,
  ): Promise<AiCashSettlement> {
    const weightedUnits = weightedAiUnits(usage, 1);
    const computedMinor = computeDeepSeekOverageMinor(
      usage,
      this.deepSeekOverageMinorPer100kUnits,
    );
    const fingerprint = stableFingerprint({
      authorizationId,
      usage,
      rate: this.deepSeekOverageMinorPer100kUnits,
      formulaVersion: AI_USAGE_FORMULA_VERSION,
    });
    return await this.store.transaction((state) => {
      const idempotencyKey = `ai-cash-usage:${usageId}`;
      const replay = state.idempotencies.get(idempotencyKey);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new Error("Conflicting AI cash usage event");
        }
        return replay.response as AiCashSettlement;
      }
      const reservation = state.aiCashReservations.get(authorizationId);
      if (!reservation) throw new Error("AI cash reservation is missing");
      const chargedMinor = Math.min(computedMinor, reservation.reservedMinor);
      const releaseMinor = reservation.reservedMinor - chargedMinor;
      const balance = state.balances.get(reservation.accountId);
      if (balance) {
        const deductReserved = Math.min(
          balance.reservedMinor,
          reservation.reservedMinor,
        );
        balance.reservedMinor -= deductReserved;
        balance.availableMinor += releaseMinor;
      }
      state.ledger.push({
        ledgerEntryId: randomId("led"),
        accountId: reservation.accountId,
        kind: "usage_charge",
        amount: {
          currency: this.currency,
          amountMinor: chargedMinor,
        },
        occurredAt: this.now().toISOString(),
        referenceId: `ai-overage:${authorizationId}`,
      });
      state.aiCashReservations.delete(authorizationId);
      const result: AiCashSettlement = {
        authorizationId,
        usageId,
        weightedUnits,
        chargedMinor,
      };
      state.idempotencies.set(idempotencyKey, {
        fingerprint,
        response: result,
      });
      return result;
    });
  }
}
