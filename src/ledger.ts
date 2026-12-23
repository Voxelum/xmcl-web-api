import { randomId } from "./account.ts";
import type { Db, MongoCollection } from "./db.ts";
import type {
  DedicatedV1Accrual,
  DedicatedV1AllocationRecord,
  DedicatedV1ServiceRecord,
} from "./dedicatedRentalV1.ts";

export type BillingResource =
  | "server_time"
  | "ai_request"
  | "ai_tokens"
  | "storage_retention";
export type MeterUnit =
  | "second"
  | "hour"
  | "request"
  | "token"
  | "byte_second";

export interface Money {
  currency: string;
  amountMinor: number;
}

export interface CashBalance {
  accountId: string;
  available: Money;
  reserved: Money;
}

export type LedgerKind =
  | "waffo_credit"
  | "reservation"
  | "reservation_release"
  | "usage_charge"
  | "shared_base_fee"
  | "shared_runtime_fee"
  | "dedicated_base_fee"
  | "dedicated_runtime_fee"
  | "dedicated_pool_credit"
  | "dedicated_pool_refund"
  | "dedicated_pool_reservation"
  | "dedicated_pool_reservation_release"
  | "dedicated_pool_base_fee"
  | "dedicated_pool_runtime_fee"
  | "plus_base_fee"
  | "refund"
  | "balance_adjust";

export interface LedgerEntry {
  ledgerEntryId: string;
  accountId: string;
  kind: LedgerKind;
  amount: Money;
  occurredAt: string;
  referenceId: string;
  dedicatedUsage?: {
    allocationId: string;
    actualSeconds: number;
    minimumAdjustmentSeconds: number;
    exactNumerator: string;
    denominator: 3600;
  };
}

export interface CashRate {
  rateVersion: number;
  resource: BillingResource;
  unit: MeterUnit;
  amountMinorPerUnit: number;
  effectiveAt: string;
  retiredAt?: string;
}

export interface StoredIdempotency {
  fingerprint: string;
  response: unknown;
}

export type BillingOrderIntent =
  | { kind: "wallet_top_up" }
  | { kind: "plus_pass"; months: 1 | 3 | 12 }
  | { kind: "plus_subscription" }
  | {
    kind: "dedicated_starter_pack";
    offerId: string;
    offerVersion: number;
    name?: string;
    subdomain?: string;
    runtimeTopUpMinor: number;
  }
  | {
    kind: "dedicated_service_funding";
    serviceId: string;
    shareCode: string;
    contributorLabel?: string;
  };

export interface BillingOrderFulfillment {
  status: "fulfilled" | "failed";
  fulfilledAt: string;
  serviceId?: string;
  subscriptionId?: string;
  errorCode?: string;
}

export interface DedicatedFundingLinkRecord {
  serviceId: string;
  accountId: string;
  shareCode: string;
  enabled: boolean;
  totalContributedMinor: number;
  contributionCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DedicatedPoolLedgerEntry {
  ledgerEntryId: string;
  serviceId: string;
  kind:
    | "dedicated_pool_credit"
    | "dedicated_pool_refund"
    | "dedicated_pool_reservation"
    | "dedicated_pool_reservation_release"
    | "dedicated_pool_base_fee"
    | "dedicated_pool_runtime_fee";
  amount: Money;
  occurredAt: string;
  referenceId: string;
  contributorLabel?: string;
  orderId?: string;
}

export interface BillingOrder {
  orderId: string;
  accountId: string;
  amount: Money;
  /** Missing on legacy records and therefore treated as PayPal-only history. */
  provider?: "waffo" | "paypal";
  providerOrderId?: string;
  approvalUrl?: string;
  providerCreation?: {
    attemptId: string;
    startedAt: string;
  };
  providerCreationFailure?: {
    attemptId: string;
    failedAt: string;
    code:
      | "provider_unavailable"
      | "provider_invalid_response"
      | "provider_error";
  };
  status: "pending" | "completed" | "failed";
  /** Gross amount collected by Waffo, including provider-calculated tax. */
  providerPaidTotalMinor?: number;
  intent?: BillingOrderIntent;
  fulfillment?: BillingOrderFulfillment;
  productKind?: "onetime" | "subscription";
  createdAt: string;
  updatedAt?: string;
}

export interface StoredAuthorization {
  authorizationId: string;
  accountId: string;
  producerId: string;
  resource: BillingResource;
  sourceId: string;
  expectedQuantity: number;
  unit: MeterUnit;
  settlementIntervalSeconds: number;
  rate: CashRate;
  reservedMinor: number;
  poolReservedMinor?: number;
  walletReservedMinor?: number;
  status: "authorized" | "rejected" | "expired" | "released";
  expiresAt: string;
  settledAt?: string;
  settlementMode?: "dedicated_cumulative_v1";
}

export interface UsageStreamCursor {
  lastSequence?: number;
  lastIntervalEnd?: string;
}

export interface AllowanceUsage {
  aiUnits: number;
  turnEgressBytes: number;
  aiEscalations?: number;
}

export interface AiAllowanceReservation {
  authorizationId: string;
  accountId: string;
  allocations: Array<{ sourceKey: string; units: number }>;
  maximumUnits: number;
  createdAt: string;
}

export interface AiEscalationSession {
  escalationId: string;
  accountId: string;
  sourceKey?: string;
  mode: "included" | "payg";
  turns: number;
  createdAt: string;
  lastUsedAt: string;
  periodEndsAt?: string;
}

export interface AiCashReservation {
  authorizationId: string;
  accountId: string;
  reservedMinor: number;
  escalationId?: string;
  createdAt: string;
}

export interface TurnCredentialIssuance {
  credentialState?: "pending" | "ready";
  /** Conservative provider expiry bound, including generation response latency. */
  exclusionExpiresAt?: string;
  encryptedCredentials?: { iv: string; ciphertext: string };
  customIdentifier: string;
  /** Opaque XMCL issuance correlation ID. Legacy issuance records omit it. */
  turnSessionId?: string;
  accountId: string;
  sourceKey: string;
  issuedAt: string;
  expiresAt: string;
  observedEgressBytes: number;
}

export interface BillingState {
  dedicatedV1Services: Map<string, DedicatedV1ServiceRecord>;
  dedicatedV1Allocations: Map<string, DedicatedV1AllocationRecord>;
  dedicatedV1Accruals: Map<string, DedicatedV1Accrual>;
  dedicatedPoolBalances: Map<string, { availableMinor: number; reservedMinor: number }>;
  dedicatedFundingLinks: Map<string, DedicatedFundingLinkRecord>;
  dedicatedFundingLinksByCode: Map<string, string>;
  dedicatedPoolLedger: DedicatedPoolLedgerEntry[];
  balances: Map<string, { availableMinor: number; reservedMinor: number }>;
  ledger: LedgerEntry[];
  idempotencies: Map<string, StoredIdempotency>;
  orders: Map<string, BillingOrder>;
  ordersByProviderId: Map<string, string>;
  authorizations: Map<string, StoredAuthorization>;
  settlementsByEventId: Map<string, unknown>;
  settlements: unknown[];
  streams: Map<string, UsageStreamCursor>;
  webhookEventIds: Set<string>;
  webhookRawBodies: Map<string, string>;
  refundTotalsByOrderId: Map<string, number>;
  providerRefundTotalsByOrderId: Map<string, number>;
  adminOperations: Map<string, unknown>;
  sharedHostingSubscriptions: Map<string, unknown>;
  plusSubscriptions: Map<string, unknown>;
  allowanceUsage: Map<string, AllowanceUsage>;
  aiAllowanceReservations: Map<string, AiAllowanceReservation>;
  aiEscalations: Map<string, AiEscalationSession>;
  aiCashReservations: Map<string, AiCashReservation>;
  turnCredentialIssuances: Map<string, TurnCredentialIssuance>;
  turnMeteringEnabled: boolean;
  sharedRuntimeWatermarks: Map<
    string,
    { assignmentId: string; startedAt: string; settledHours: number }
  >;
}

function emptyState(): BillingState {
  return {
    dedicatedV1Services: new Map(),
    dedicatedV1Allocations: new Map(),
    dedicatedV1Accruals: new Map(),
    dedicatedPoolBalances: new Map(),
    dedicatedFundingLinks: new Map(),
    dedicatedFundingLinksByCode: new Map(),
    dedicatedPoolLedger: [],
    balances: new Map(),
    ledger: [],
    idempotencies: new Map(),
    orders: new Map(),
    ordersByProviderId: new Map(),
    authorizations: new Map(),
    settlementsByEventId: new Map(),
    settlements: [],
    streams: new Map(),
    webhookEventIds: new Set(),
    webhookRawBodies: new Map(),
    refundTotalsByOrderId: new Map(),
    providerRefundTotalsByOrderId: new Map(),
    adminOperations: new Map(),
    sharedHostingSubscriptions: new Map(),
    plusSubscriptions: new Map(),
    allowanceUsage: new Map(),
    aiAllowanceReservations: new Map(),
    aiEscalations: new Map(),
    aiCashReservations: new Map(),
    turnCredentialIssuances: new Map(),
    turnMeteringEnabled: false,
    sharedRuntimeWatermarks: new Map(),
  };
}

function copyState(state: BillingState): BillingState {
  return structuredClone(state);
}

/**
 * A persistence boundary for Billing. Production implementations must apply the
 * callback as one atomic conditional transaction; this memory implementation is
 * deliberately only suitable for direct tests and local composition.
 */
export interface BillingStore {
  transaction<T>(callback: (state: BillingState) => Promise<T> | T): Promise<T>;
  read<T>(callback: (state: BillingState) => T): Promise<T>;
}

export class MemoryBillingStore implements BillingStore {
  private state = emptyState();
  private tail: Promise<void> = Promise.resolve();

  async transaction<T>(
    callback: (state: BillingState) => Promise<T> | T,
  ): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const next = copyState(this.state);
      const result = await callback(next);
      this.state = next;
      return structuredClone(result);
    } finally {
      release();
    }
  }

  async read<T>(callback: (state: BillingState) => T): Promise<T> {
    await this.tail;
    return structuredClone(callback(this.state));
  }
}

export const BILLING_STATE_COLLECTION = "xmcl_billing_state";

interface SerializedBillingState {
  dedicatedV1Services?: [string, DedicatedV1ServiceRecord][];
  dedicatedV1Allocations?: [string, DedicatedV1AllocationRecord][];
  dedicatedV1Accruals?: [string, DedicatedV1Accrual][];
  dedicatedPoolBalances?: [string, { availableMinor: number; reservedMinor: number }][];
  dedicatedFundingLinks?: [string, DedicatedFundingLinkRecord][];
  dedicatedFundingLinksByCode?: [string, string][];
  dedicatedPoolLedger?: DedicatedPoolLedgerEntry[];
  balances: [string, { availableMinor: number; reservedMinor: number }][];
  ledger: LedgerEntry[];
  idempotencies: [string, StoredIdempotency][];
  orders: [string, BillingOrder][];
  ordersByProviderId: [string, string][];
  authorizations: [string, StoredAuthorization][];
  settlementsByEventId: [string, unknown][];
  settlements: unknown[];
  streams: [string, UsageStreamCursor][];
  webhookEventIds: string[];
  webhookRawBodies: [string, string][];
  refundTotalsByOrderId?: [string, number][];
  providerRefundTotalsByOrderId?: [string, number][];
  adminOperations: [string, unknown][];
  sharedHostingSubscriptions: [string, unknown][];
  plusSubscriptions?: [string, unknown][];
  allowanceUsage?: [string, AllowanceUsage][];
  aiAllowanceReservations?: [string, AiAllowanceReservation][];
  aiEscalations?: [string, AiEscalationSession][];
  aiCashReservations?: [string, AiCashReservation][];
  turnCredentialIssuances?: [string, TurnCredentialIssuance][];
  turnMeteringEnabled?: boolean;
  sharedRuntimeWatermarks: [
    string,
    { assignmentId: string; startedAt: string; settledHours: number },
  ][];
}

interface BillingStateDocument {
  _id: string;
  version: number;
  state: SerializedBillingState;
  lease?: { token: string; expiresAt: Date };
}

export interface MongoBillingStoreOptions {
  collectionName?: string;
  now?: () => Date;
  lockLeaseMs?: number;
  lockWaitMs?: number;
  createLockToken?: () => string;
}

function serializeState(state: BillingState): SerializedBillingState {
  return {
    dedicatedV1Services: [...state.dedicatedV1Services.entries()],
    dedicatedV1Allocations: [...state.dedicatedV1Allocations.entries()],
    dedicatedV1Accruals: [...state.dedicatedV1Accruals.entries()],
    dedicatedPoolBalances: [...state.dedicatedPoolBalances.entries()],
    dedicatedFundingLinks: [...state.dedicatedFundingLinks.entries()],
    dedicatedFundingLinksByCode: [...state.dedicatedFundingLinksByCode.entries()],
    dedicatedPoolLedger: structuredClone(state.dedicatedPoolLedger),
    balances: [...state.balances.entries()],
    ledger: structuredClone(state.ledger),
    idempotencies: [...state.idempotencies.entries()],
    orders: [...state.orders.entries()],
    ordersByProviderId: [...state.ordersByProviderId.entries()],
    authorizations: [...state.authorizations.entries()],
    settlementsByEventId: [...state.settlementsByEventId.entries()],
    settlements: structuredClone(state.settlements),
    streams: [...state.streams.entries()],
    webhookEventIds: [...state.webhookEventIds],
    webhookRawBodies: [...state.webhookRawBodies.entries()],
    refundTotalsByOrderId: [...state.refundTotalsByOrderId.entries()],
    providerRefundTotalsByOrderId: [
      ...state.providerRefundTotalsByOrderId.entries(),
    ],
    adminOperations: [...state.adminOperations.entries()],
    sharedHostingSubscriptions: [...state.sharedHostingSubscriptions.entries()],
    plusSubscriptions: [...state.plusSubscriptions.entries()],
    allowanceUsage: [...state.allowanceUsage.entries()],
    aiAllowanceReservations: [...state.aiAllowanceReservations.entries()],
    aiEscalations: [...state.aiEscalations.entries()],
    aiCashReservations: [...state.aiCashReservations.entries()],
    turnCredentialIssuances: [...state.turnCredentialIssuances.entries()],
    turnMeteringEnabled: state.turnMeteringEnabled,
    sharedRuntimeWatermarks: [...state.sharedRuntimeWatermarks.entries()],
  };
}

function requireArray<T>(value: unknown, field: string): T[] {
  if (!Array.isArray(value)) {
    throw new Error(`Malformed persisted billing state: ${field}`);
  }
  return value as T[];
}

function deserializeState(value: unknown): BillingState {
  if (!value || typeof value !== "object") {
    throw new Error("Malformed persisted billing state");
  }
  const state = value as Partial<SerializedBillingState>;
  return {
    dedicatedV1Services: new Map(
      requireArray(state.dedicatedV1Services ?? [], "dedicatedV1Services"),
    ),
    dedicatedV1Allocations: new Map(
      requireArray(
        state.dedicatedV1Allocations ?? [],
        "dedicatedV1Allocations",
      ),
    ),
    dedicatedV1Accruals: new Map(
      requireArray(state.dedicatedV1Accruals ?? [], "dedicatedV1Accruals"),
    ),
    dedicatedPoolBalances: new Map(
      requireArray(
        state.dedicatedPoolBalances ?? [],
        "dedicatedPoolBalances",
      ),
    ),
    dedicatedFundingLinks: new Map(
      requireArray(
        state.dedicatedFundingLinks ?? [],
        "dedicatedFundingLinks",
      ),
    ),
    dedicatedFundingLinksByCode: new Map(
      requireArray(
        state.dedicatedFundingLinksByCode ?? [],
        "dedicatedFundingLinksByCode",
      ),
    ),
    dedicatedPoolLedger: structuredClone(
      requireArray<DedicatedPoolLedgerEntry>(
        state.dedicatedPoolLedger ?? [],
        "dedicatedPoolLedger",
      ),
    ),
    balances: new Map(requireArray(state.balances, "balances")),
    ledger: structuredClone(requireArray<LedgerEntry>(state.ledger, "ledger")),
    idempotencies: new Map(requireArray(state.idempotencies, "idempotencies")),
    orders: new Map(requireArray(state.orders, "orders")),
    ordersByProviderId: new Map(
      requireArray(state.ordersByProviderId, "ordersByProviderId"),
    ),
    authorizations: new Map(
      requireArray(state.authorizations, "authorizations"),
    ),
    settlementsByEventId: new Map(
      requireArray(state.settlementsByEventId, "settlementsByEventId"),
    ),
    settlements: structuredClone(
      requireArray<unknown>(state.settlements, "settlements"),
    ),
    streams: new Map(requireArray(state.streams, "streams")),
    webhookEventIds: new Set(
      requireArray<string>(state.webhookEventIds, "webhookEventIds"),
    ),
    webhookRawBodies: new Map(
      requireArray(state.webhookRawBodies, "webhookRawBodies"),
    ),
    refundTotalsByOrderId: new Map(
      state.refundTotalsByOrderId ?? [],
    ),
    providerRefundTotalsByOrderId: new Map(
      state.providerRefundTotalsByOrderId ?? [],
    ),
    adminOperations: new Map(
      requireArray(state.adminOperations, "adminOperations"),
    ),
    sharedHostingSubscriptions: new Map(
      requireArray(
        state.sharedHostingSubscriptions ?? [],
        "sharedHostingSubscriptions",
      ),
    ),
    plusSubscriptions: new Map(
      requireArray(state.plusSubscriptions ?? [], "plusSubscriptions"),
    ),
    allowanceUsage: new Map(
      requireArray(state.allowanceUsage ?? [], "allowanceUsage"),
    ),
    aiAllowanceReservations: new Map(
      requireArray(
        state.aiAllowanceReservations ?? [],
        "aiAllowanceReservations",
      ),
    ),
    aiEscalations: new Map(
      requireArray(state.aiEscalations ?? [], "aiEscalations"),
    ),
    aiCashReservations: new Map(
      requireArray(state.aiCashReservations ?? [], "aiCashReservations"),
    ),
    turnCredentialIssuances: new Map(
      requireArray(
        state.turnCredentialIssuances ?? [],
        "turnCredentialIssuances",
      ),
    ),
    turnMeteringEnabled: state.turnMeteringEnabled ?? false,
    sharedRuntimeWatermarks: new Map(
      requireArray(
        state.sharedRuntimeWatermarks ?? [],
        "sharedRuntimeWatermarks",
      ),
    ),
  };
}

function documentFrom(value: unknown): BillingStateDocument | undefined {
  const document = value && typeof value === "object" && "value" in value
    ? (value as { value?: unknown }).value
    : value;
  if (
    !document || typeof document !== "object" ||
    typeof (document as { _id?: unknown })._id !== "string" ||
    typeof (document as { version?: unknown }).version !== "number"
  ) {
    return undefined;
  }
  return document as BillingStateDocument;
}

function didMatch(result: unknown): boolean {
  return typeof result === "object" && result !== null &&
    ("matchedCount" in result || "modifiedCount" in result) &&
    (Number((result as { matchedCount?: unknown }).matchedCount) > 0 ||
      Number((result as { modifiedCount?: unknown }).modifiedCount) > 0);
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Cosmos DB's Mongo API cannot be assumed to provide multi-document
 * transactions across every account configuration. The billing aggregate is
 * therefore committed as one versioned document. A lease serializes callbacks
 * that mutate the generic BillingState, including its idempotency registry.
 *
 * Provider I/O must never be performed from a transaction callback. Callers
 * persist an idempotent intent, release the lease, invoke the provider with
 * that intent's stable request ID, then conditionally reconcile the response.
 */
export class MongoBillingStore implements BillingStore {
  private readonly collection: MongoCollection;
  private readonly now: () => Date;
  private readonly lockLeaseMs: number;
  private readonly lockWaitMs: number;
  private readonly createLockToken: () => string;

  constructor(
    db: Db,
    options: MongoBillingStoreOptions = {},
  ) {
    this.collection = db.collection(
      options.collectionName ?? BILLING_STATE_COLLECTION,
    );
    this.now = options.now ?? (() => new Date());
    this.lockLeaseMs = options.lockLeaseMs ?? 120_000;
    this.lockWaitMs = options.lockWaitMs ?? 10_000;
    this.createLockToken = options.createLockToken ??
      (() => randomId("bill_lock"));
    if (this.lockLeaseMs <= 0 || this.lockWaitMs <= 0) {
      throw new Error("Billing lock durations must be positive");
    }
  }

  async transaction<T>(
    callback: (state: BillingState) => Promise<T> | T,
  ): Promise<T> {
    const locked = await this.acquire();
    try {
      const next = deserializeState(locked.document.state);
      const result = await callback(next);
      const committed = await this.collection.updateOne(
        {
          _id: locked.document._id,
          version: locked.document.version,
          "lease.token": locked.token,
        },
        {
          $set: { state: serializeState(next) },
          $inc: { version: 1 },
          $unset: { lease: "" },
        },
      );
      if (!didMatch(committed)) {
        throw new Error(
          "Billing transaction lease was lost before its state could be committed",
        );
      }
      return structuredClone(result);
    } catch (error) {
      await this.release(locked.token);
      throw error;
    }
  }

  async read<T>(callback: (state: BillingState) => T): Promise<T> {
    const filter = { _id: "billing-state-v1" };
    let raw = await this.collection.findOne(filter);
    if (raw == null) {
      await this.ensureStateDocument();
      raw = await this.collection.findOne(filter);
    }
    const document = documentFrom(raw);
    if (!document) throw new Error("Billing state document is unavailable");
    return structuredClone(callback(deserializeState(document.state)));
  }

  private async ensureStateDocument() {
    await this.collection.updateOne(
      { _id: "billing-state-v1" },
      {
        $setOnInsert: {
          _id: "billing-state-v1",
          version: 0,
          state: serializeState(emptyState()),
        },
      },
      { upsert: true },
    );
  }

  private async acquire(): Promise<{
    token: string;
    document: BillingStateDocument;
  }> {
    let ensured = false;
    const deadline = this.now().getTime() + this.lockWaitMs;
    while (this.now().getTime() < deadline) {
      const token = this.createLockToken();
      const now = this.now();
      const document = documentFrom(
        await this.collection.findOneAndUpdate(
          {
            _id: "billing-state-v1",
            $or: [
              { lease: { $exists: false } },
              { "lease.expiresAt": { $lte: now } },
            ],
          },
          {
            $set: {
              lease: {
                token,
                expiresAt: new Date(now.getTime() + this.lockLeaseMs),
              },
            },
          },
          { returnDocument: "after" },
        ),
      );
      if (document?.lease?.token === token) {
        return { token, document };
      }
      // A miss can mean either contention or an empty collection. Never
      // upsert with the lease predicate or retry a thrown write.
      if (!ensured) {
        ensured = true;
        await this.ensureStateDocument();
        continue;
      }
      await sleep(25);
    }
    throw new Error("Timed out waiting for the billing state lease");
  }

  private async release(token: string) {
    await this.collection.updateOne(
      { _id: "billing-state-v1", "lease.token": token },
      { $unset: { lease: "" } },
    );
  }
}
