import type { BillingStore, TurnCredentialIssuance } from "./ledger.ts";
import {
  allowanceSourceKey,
  XMCL_PLUS_OFFER,
  type XmclPlusSubscription,
} from "./xmclPlus.ts";

const ANALYTICS_DELAY_MS = 2 * 60 * 1_000;
const FINALIZATION_WINDOW_MS = 2 * 60 * 60 * 1_000;

export interface TurnAnalyticsConfig {
  accountId: string;
  apiToken: string;
}

export interface TurnMeteringSweepResult {
  queried: number;
  settledCredentials: number;
  settledEgressBytes: number;
}

export class TurnCredentialMeter {
  constructor(
    private readonly store: BillingStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reserve(
    accountId: string,
    customIdentifier: string,
    ttlSeconds: number,
    turnSessionId: string = crypto.randomUUID(),
  ): Promise<{ issuance: TurnCredentialIssuance; fresh: boolean } | undefined> {
    return await this.allocate(accountId, customIdentifier, ttlSeconds, turnSessionId, true);
  }

  async authorize(
    accountId: string,
    customIdentifier: string,
    ttlSeconds: number,
    turnSessionId: string = crypto.randomUUID(),
  ): Promise<boolean> {
    return !!(await this.allocate(accountId, customIdentifier, ttlSeconds, turnSessionId, false));
  }

  private async allocate(accountId: string, customIdentifier: string, ttlSeconds: number,
    turnSessionId: string, reuse: boolean) {
    const now = this.now();
    return await this.store.transaction((state) => {
      const subscription = [
        ...state.plusSubscriptions.values(),
      ].map((value) => value as XmclPlusSubscription).find((value) =>
        value.accountId === accountId &&
        value.status === "active" &&
        Date.parse(value.currentPeriodStartedAt) <= now.getTime() &&
        Date.parse(value.currentPeriodEndsAt) > now.getTime()
      );
      if (!subscription) return undefined;
      const source = {
        source: "plus" as const,
        referenceId: subscription.subscriptionId,
        aiUnits: XMCL_PLUS_OFFER.aiUnitsPerPeriod,
        turnEgressBytes: XMCL_PLUS_OFFER.turnEgressBytesPerPeriod,
        periodStartedAt: subscription.currentPeriodStartedAt,
        periodEndsAt: subscription.currentPeriodEndsAt,
      };
      const key = allowanceSourceKey(source);
      if (
        (state.allowanceUsage.get(key)?.turnEgressBytes ?? 0) >=
          source.turnEgressBytes
      ) return undefined;
      const existing = [...state.turnCredentialIssuances.values()].filter((issuance) =>
        issuance.accountId === accountId &&
        (issuance.credentialState !== "ready" || Date.parse(issuance.exclusionExpiresAt ?? issuance.expiresAt) > now.getTime())
      );
      // Legacy and pending records have unknown provider outcomes: never auto-unlock.
      if (existing.length) {
        const issuance = existing[0];
        if (!reuse) return undefined;
        if (existing.length !== 1 || issuance.credentialState !== "ready" ||
          !issuance.encryptedCredentials || !issuance.turnSessionId ||
          Date.parse(issuance.expiresAt) <= now.getTime()) {
          throw new Error("TURN issuance outcome unavailable");
        }
        return { issuance, fresh: false };
      }
      state.turnCredentialIssuances.set(customIdentifier, {
        customIdentifier,
        credentialState: "pending",
        turnSessionId,
        accountId,
        sourceKey: key,
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlSeconds * 1_000).toISOString(),
        observedEgressBytes: 0,
      });
      state.turnMeteringEnabled = true;
      return { issuance: state.turnCredentialIssuances.get(customIdentifier)!, fresh: true };
    });
  }

  async complete(identifier: string, encryptedCredentials: NonNullable<TurnCredentialIssuance["encryptedCredentials"]>): Promise<void> {
    await this.store.transaction((state) => {
      const issuance = state.turnCredentialIssuances.get(identifier);
      if (!issuance || issuance.credentialState !== "pending") throw new Error("Invalid TURN reservation");
      const ttlMs = Date.parse(issuance.expiresAt) - Date.parse(issuance.issuedAt);
      issuance.exclusionExpiresAt = new Date(this.now().getTime() + ttlMs).toISOString();
      issuance.encryptedCredentials = encryptedCredentials;
      issuance.credentialState = "ready";
    });
  }

  async dueForAnalytics(at: Date): Promise<TurnCredentialIssuance[]> {
    const cutoff = at.getTime() - ANALYTICS_DELAY_MS;
    return await this.store.read((state) =>
      [...state.turnCredentialIssuances.values()].filter((issuance) =>
        Date.parse(issuance.issuedAt) < cutoff &&
        Date.parse(issuance.exclusionExpiresAt ?? issuance.expiresAt) + FINALIZATION_WINDOW_MS > at.getTime()
      )
    );
  }

  async settle(
    customIdentifier: string,
    cumulativeEgressBytes: number,
  ): Promise<number> {
    if (
      !Number.isSafeInteger(cumulativeEgressBytes) ||
      cumulativeEgressBytes < 0
    ) throw new Error("Invalid TURN egress byte count");
    return await this.store.transaction((state) => {
      const issuance = state.turnCredentialIssuances.get(customIdentifier);
      if (!issuance) return 0;
      const delta = Math.max(
        0,
        cumulativeEgressBytes - issuance.observedEgressBytes,
      );
      if (delta === 0) return 0;
      const usage = state.allowanceUsage.get(issuance.sourceKey) ?? {
        aiUnits: 0,
        turnEgressBytes: 0,
      };
      usage.turnEgressBytes += delta;
      state.allowanceUsage.set(issuance.sourceKey, usage);
      issuance.observedEgressBytes = cumulativeEgressBytes;
      state.turnCredentialIssuances.set(customIdentifier, issuance);
      return delta;
    });
  }

  async pruneFinalized(at: Date): Promise<void> {
    await this.store.transaction((state) => {
      for (const [identifier, issuance] of state.turnCredentialIssuances) {
        if (
          issuance.credentialState === "ready" &&
          Date.parse(issuance.exclusionExpiresAt ?? issuance.expiresAt) + FINALIZATION_WINDOW_MS <=
            at.getTime()
        ) {
          state.turnCredentialIssuances.delete(identifier);
        }
      }
    });
  }
}

async function queryCredentialEgress(
  issuance: TurnCredentialIssuance,
  config: TurnAnalyticsConfig,
  at: Date,
  fetcher: typeof fetch,
): Promise<number> {
  const end = new Date(
    Math.min(at.getTime() - ANALYTICS_DELAY_MS,
      Date.parse(issuance.exclusionExpiresAt ?? issuance.expiresAt)),
  );
  const query = `query TurnUsage($accountId: String!, $start: Time!, $end: Time!, $identifier: String!) {
    viewer {
      accounts(filter: { accountTag: $accountId }) {
        usage: callsTurnUsageAdaptiveGroups(
          limit: 1
          filter: {
            datetimeMinute_gt: $start
            datetimeMinute_lt: $end
            customIdentifier: $identifier
          }
        ) {
          sum { egressBytes }
        }
      }
    }
  }`;
  const response = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      variables: {
        accountId: config.accountId,
        start: issuance.issuedAt,
        end: end.toISOString(),
        identifier: issuance.customIdentifier,
      },
    }),
  });
  if (!response.ok) {
    throw new Error(`Cloudflare TURN Analytics returned ${response.status}`);
  }
  const body = await response.json() as {
    data?: {
      viewer?: {
        accounts?: Array<{
          usage?: Array<{ sum?: { egressBytes?: unknown } }>;
        }>;
      };
    };
    errors?: Array<{ message?: unknown }>;
  };
  if (body.errors?.length) {
    throw new Error("Cloudflare TURN Analytics rejected the query");
  }
  const value = body.data?.viewer?.accounts?.[0]?.usage?.[0]?.sum?.egressBytes ??
    0;
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("Cloudflare TURN Analytics returned invalid egress");
  }
  return bytes;
}

export async function runTurnMeteringSweep(
  meter: TurnCredentialMeter,
  config: TurnAnalyticsConfig,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<TurnMeteringSweepResult> {
  const issuances = await meter.dueForAnalytics(at);
  let settledCredentials = 0;
  let settledEgressBytes = 0;
  for (const issuance of issuances) {
    const cumulative = await queryCredentialEgress(
      issuance,
      config,
      at,
      fetcher,
    );
    const settled = await meter.settle(
      issuance.customIdentifier,
      cumulative,
    );
    if (settled > 0) settledCredentials += 1;
    settledEgressBytes += settled;
  }
  await meter.pruneFinalized(at);
  return {
    queried: issuances.length,
    settledCredentials,
    settledEgressBytes,
  };
}
