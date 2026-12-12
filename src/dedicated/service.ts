import { AccountError, randomId } from "../account.ts";
import {
  requireNonNegativeSafeInteger,
  requirePositiveSafeInteger,
  stableFingerprint,
} from "../billing.ts";
import type {
  DedicatedV1ModpackConfig,
  DedicatedV1ServerSettings,
} from "../dedicatedV1Modpack.ts";
import {
  buildServiceHostname,
  DEDICATED_V1_RESERVED_SUBDOMAINS,
  DEDICATED_V1_SUBDOMAIN_RE,
  normalizeDnsBaseDomain,
  sanitizeSubdomainCandidate,
  validateSubdomainLabel,
} from "../dedicatedV1Dns.ts";
import type {
  BillingState,
  BillingStore,
  LedgerEntry,
  Money,
} from "../ledger.ts";
import {
  DEFAULT_DEDICATED_V1_OFFERS,
  LEGACY_DEDICATED_V1_OFFER_ALIASES,
  type DedicatedV1Offer,
} from "./catalog.ts";
import {
  DEFAULT_IDLE_AUTO_STOP_MINUTES,
  FAILED_START_WINDOW_MS,
  LEASE_RENEWAL_INCREMENT_SECONDS,
  LEASE_RENEWAL_THRESHOLD_MS,
  MAX_COMMAND_LENGTH,
  MAX_FAILED_STARTS_PER_WINDOW,
  MAX_LEAN_BUNDLE_BYTES,
  MAX_PENDING_COMMANDS,
  MAX_RECENT_PRE_READY_FAILURES,
  MAX_WORLD_DOWNLOADS_PER_DAY,
  PRE_READY_FAILURE_RETENTION_MS,
  WORLD_DOWNLOAD_WINDOW_MS,
  appendConsoleTail,
  pruneRecentIsoTimestamps,
  sanitizeConsoleLine,
  sanitizeServerSettings,
  tierLimitsForOffer,
} from "./settings.ts";
import {
  addCalendarMonth,
  appendLedger,
  balanceOf,
  checkedMoneyInteger,
  exactNumerator,
  safeTokenEqual,
  scopeKey,
} from "./billing.ts";

export type DedicatedV1ServiceStatus = "active" | "past_due" | "cancelled";

export interface DedicatedV1PendingCommand {
  commandId: string;
  command: string;
  createdAt: string;
}

export interface DedicatedV1CanonicalSnapshot {
  revisionId: string;
  allocationId: string;
  generation: number;
  blobKey: string;
  /** Logical storage region code (e.g. `"cn-taiwan-2"`). Undefined = legacy default Blob account. */
  blobRegion?: string;
  sha256: string;
  sizeBytes: number;
  committedAt: string;
}

export interface DedicatedV1PendingBundleUpload {
  bundleId: string;
  blobKey: string;
  blobRegion?: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface DedicatedV1ServiceRecord {
  serviceId: string;
  accountId: string;
  name: string;
  subdomain?: string;
  hostname?: string;
  offer: DedicatedV1Offer;
  status: DedicatedV1ServiceStatus;
  generation: number;
  activeAllocationId?: string;
  canonical?: DedicatedV1CanonicalSnapshot;
  modpack?: DedicatedV1ModpackConfig;
  serverSettings?: DedicatedV1ServerSettings;
  /** Idle auto-stop timeout in minutes (default 20; 0 disables). */
  idleAutoStopMinutes?: number;
  pendingBundleUpload?: DedicatedV1PendingBundleUpload;
  /** Recent ISO timestamps of pre-ready failed starts (within 24h, capped at 10) for anti-abuse cooldown. */
  recentPreReadyFailures?: string[];
  /** Recent ISO timestamps of world snapshot downloads (within 24h) for egress rate limiting. */
  recentWorldDownloads?: string[];
  currentPeriodStartedAt: string;
  currentPeriodEndsAt: string;
  createdAt: string;
  updatedAt: string;
}

export type DedicatedV1AllocationStage =
  | "creating"
  | "bootstrapping"
  | "enrolled"
  | "ready"
  | "stopping"
  | "saved"
  | "releasing"
  | "released"
  | "failed";

export interface DedicatedV1Usage {
  reachedReadiness: boolean;
  actualSeconds: number;
  minimumAdjustmentSeconds: number;
  exactNumerator: string;
  denominator: 3600;
  chargedMinor: number;
  finalized: boolean;
}

export interface DedicatedV1PendingUpload {
  revisionId: string;
  blobKey: string;
  blobRegion?: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface DedicatedV1AllocationRecord {
  allocationId: string;
  serviceId: string;
  accountId: string;
  generation: number;
  offer: DedicatedV1Offer;
  stage: DedicatedV1AllocationStage;
  desiredState: "running" | "stop";
  authorizationId: string;
  reservedMinor: number;
  instanceName: string;
  instanceId?: string;
  createTaskUUID?: string;
  deleteTaskUUID?: string;
  ip?: string;
  mcPort: number;
  sshPort: number;
  sshHostFingerprint?: string;
  sshPinnedAt?: string;
  /** Single-use enrollment token written by one-shot SSH bootstrap; redacted in public API views. */
  enrollmentToken?: string;
  enrollmentConsumed?: boolean;
  /** Scoped agent bearer token issued after enrollment; redacted in public API views. */
  agentToken?: string;
  pendingUpload?: DedicatedV1PendingUpload;
  savedRevisionId?: string;
  lastError?: string;
  lastHeartbeatAt?: string;
  leaseExpiresAt: string;
  /** Bounded rolling tail of recent Minecraft console lines (max 120). */
  consoleTail?: string[];
  /** Bounded queue of pending console commands to dispatch to Agent (max 20). */
  pendingCommands?: DedicatedV1PendingCommand[];
  onlinePlayers?: number;
  onlinePlayerNames?: string[];
  idleSince?: string;
  stopReason?: string;
  /** Timestamp when VM first reached STARTED status (used for SSH-unreachable replacement threshold). */
  providerStartedAt?: string;
  /** Number of automatic VM replacement retries performed for this allocation (max 1). */
  vmReplacementCount?: number;
  usage: DedicatedV1Usage;
  createdAt: string;
  readyAt?: string;
  stoppedAt?: string;
  releasedAt?: string;
  updatedAt: string;
}

export function sanitizeAllocationForPublic(
  alloc: DedicatedV1AllocationRecord,
): DedicatedV1AllocationRecord {
  const copy = structuredClone(alloc);
  delete copy.enrollmentToken;
  delete copy.agentToken;
  return copy;
}

export interface DedicatedV1Accrual {
  numerator: string;
  settledMinor: number;
}

/**
 * Legacy offerId aliases kept for backward compatibility with existing staging
 * services and clients created before the 3-tier Together catalog rollout.
 */

export interface DedicatedV1ServiceOptions {
  currency?: string;
  offers?: readonly DedicatedV1Offer[];
  now?: () => Date;
  createId?: (prefix: string) => string;
  /** Initial reservation window per cold start (defaults to 2 hours = 1h min + headroom). */
  initialReservationSeconds?: number;
  /** Optional DNS suffix for dynamic subdomains (e.g. "play-staging.xmcl.app" or "play.xmcl.app"). */
  dnsBaseDomain?: string;
}


export class DedicatedRentalV1Service {
  private readonly currency: string;
  private readonly offers: readonly DedicatedV1Offer[];
  private readonly now: () => Date;
  private readonly createId: (prefix: string) => string;
  private readonly initialReservationSeconds: number;
  private readonly dnsBaseDomain?: string;

  constructor(
    private readonly store: BillingStore,
    options: DedicatedV1ServiceOptions = {},
  ) {
    this.currency = options.currency ?? "USD";
    this.offers = options.offers ?? DEFAULT_DEDICATED_V1_OFFERS;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomId;
    this.initialReservationSeconds = options.initialReservationSeconds ?? 7200;
    this.dnsBaseDomain = normalizeDnsBaseDomain(options.dnsBaseDomain);
  }

  private hydrateServiceRecord(
    service: DedicatedV1ServiceRecord,
  ): DedicatedV1ServiceRecord {
    const cloned = structuredClone(service);
    if (cloned.subdomain && this.dnsBaseDomain) {
      cloned.hostname = buildServiceHostname(
        cloned.subdomain,
        this.dnsBaseDomain,
      );
    }
    return cloned;
  }

  private assertSubdomainAvailable(
    state: BillingState,
    subdomain: string,
    excludeServiceId?: string,
  ) {
    for (const existing of state.dedicatedV1Services.values()) {
      if (existing.serviceId === excludeServiceId) continue;
      if (existing.status === "cancelled") continue;
      if (existing.subdomain === subdomain) {
        throw new AccountError(409, "subdomain_taken");
      }
    }
  }

  listOffers(): { offers: DedicatedV1Offer[]; dnsBaseDomain?: string } {
    return {
      offers: structuredClone(
        this.offers.filter((o) => o.currency === this.currency),
      ),
      ...(this.dnsBaseDomain ? { dnsBaseDomain: this.dnsBaseDomain } : {}),
    };
  }

  async listServices(accountId: string): Promise<{
    services: Array<
      DedicatedV1ServiceRecord & {
        activeAllocation?: DedicatedV1AllocationRecord;
      }
    >;
  }> {
    return await this.store.read((state) => {
      const services = [...state.dedicatedV1Services.values()]
        .filter((s) => s.accountId === accountId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((service) => {
          const active = service.activeAllocationId
            ? state.dedicatedV1Allocations.get(service.activeAllocationId)
            : undefined;
          return {
            ...this.hydrateServiceRecord(service),
            ...(active
              ? { activeAllocation: sanitizeAllocationForPublic(active) }
              : {}),
          };
        });
      return { services };
    });
  }

  async getService(accountId: string, serviceId: string): Promise<{
    service: DedicatedV1ServiceRecord;
    activeAllocation?: DedicatedV1AllocationRecord;
  }> {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const activeAllocation = service.activeAllocationId
        ? state.dedicatedV1Allocations.get(service.activeAllocationId)
        : undefined;
      return {
        service: this.hydrateServiceRecord(service),
        ...(activeAllocation
          ? { activeAllocation: sanitizeAllocationForPublic(activeAllocation) }
          : {}),
      };
    });
  }

  async getServiceInternal(
    serviceId: string,
  ): Promise<DedicatedV1ServiceRecord | undefined> {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      return service ? this.hydrateServiceRecord(service) : undefined;
    });
  }

  async createService(input: {
    accountId: string;
    offerId: string;
    offerVersion: number;
    name?: string;
    subdomain?: string;
    idempotencyKey: string;
  }): Promise<DedicatedV1ServiceRecord> {
    const canonicalOfferId = LEGACY_DEDICATED_V1_OFFER_ALIASES[input.offerId] ??
      input.offerId;
    const offer = this.offers.find(
      (candidate) =>
        (candidate.offerId === input.offerId ||
          candidate.offerId === canonicalOfferId) &&
        candidate.version === input.offerVersion &&
        candidate.currency === this.currency,
    );
    if (!offer) {
      throw new AccountError(422, "dedicated_offer_not_found");
    }
    if (offer.availabilityStatus === "coming_soon") {
      throw new AccountError(409, "dedicated_region_unavailable");
    }
    const name = (input.name ?? offer.displayName).trim();
    if (name.length < 1 || name.length > 64) {
      throw new AccountError(422, "dedicated_invalid_service_name");
    }
    const rawSubdomain = input.subdomain?.trim();
    const subdomain = rawSubdomain
      ? validateSubdomainLabel(rawSubdomain)
      : undefined;
    const hostname = buildServiceHostname(subdomain, this.dnsBaseDomain);

    const idempKey = scopeKey(
      input.accountId,
      "create_service",
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({
      offerId: offer.offerId,
      offerVersion: offer.version,
      name,
      ...(subdomain ? { subdomain } : {}),
    });

    return await this.store.transaction((state) => {
      const existingIdemp = state.idempotencies.get(idempKey);
      if (existingIdemp) {
        if (existingIdemp.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return this.hydrateServiceRecord(
          existingIdemp.response as DedicatedV1ServiceRecord,
        );
      }

      if (subdomain) {
        this.assertSubdomainAvailable(state, subdomain);
      }

      const balance = balanceOf(state, input.accountId);
      if (balance.availableMinor < offer.monthlyBaseMinor) {
        throw new AccountError(422, "insufficient_balance");
      }
      balance.availableMinor -= offer.monthlyBaseMinor;

      const started = this.now();
      const startedIso = started.toISOString();
      const endsIso = addCalendarMonth(started).toISOString();
      const serviceId = this.createId("dsvc");

      appendLedger(state, {
        ledgerEntryId: this.createId("ledger"),
        accountId: input.accountId,
        kind: "dedicated_base_fee",
        amount: {
          currency: this.currency,
          amountMinor: offer.monthlyBaseMinor,
        },
        occurredAt: startedIso,
        referenceId: serviceId,
      });

      const record: DedicatedV1ServiceRecord = {
        serviceId,
        accountId: input.accountId,
        name,
        ...(subdomain ? { subdomain } : {}),
        ...(hostname ? { hostname } : {}),
        offer: structuredClone(offer),
        status: "active",
        generation: 0,
        currentPeriodStartedAt: startedIso,
        currentPeriodEndsAt: endsIso,
        createdAt: startedIso,
        updatedAt: startedIso,
      };
      state.dedicatedV1Services.set(serviceId, record);
      state.idempotencies.set(idempKey, {
        fingerprint,
        response: structuredClone(record),
      });
      return this.hydrateServiceRecord(record);
    });
  }

  async updateServiceSubdomain(input: {
    accountId: string;
    serviceId: string;
    subdomain: string;
  }): Promise<{
    service: DedicatedV1ServiceRecord;
    previousHostname?: string;
    nextHostname?: string;
    activeAllocation?: DedicatedV1AllocationRecord;
  }> {
    const nextSubdomain = validateSubdomainLabel(input.subdomain);
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status !== "active") {
        throw new AccountError(409, "dedicated_service_not_active");
      }

      const previousHostname = service.hostname ??
        buildServiceHostname(service.subdomain, this.dnsBaseDomain);
      const nextHostname = buildServiceHostname(
        nextSubdomain,
        this.dnsBaseDomain,
      );
      const activeAllocation = service.activeAllocationId
        ? state.dedicatedV1Allocations.get(service.activeAllocationId)
        : undefined;

      if (service.subdomain === nextSubdomain) {
        if (nextHostname && service.hostname !== nextHostname) {
          service.hostname = nextHostname;
          service.updatedAt = this.now().toISOString();
        }
        return {
          service: this.hydrateServiceRecord(service),
          previousHostname,
          nextHostname,
          ...(activeAllocation
            ? {
              activeAllocation: sanitizeAllocationForPublic(activeAllocation),
            }
            : {}),
        };
      }

      this.assertSubdomainAvailable(state, nextSubdomain, service.serviceId);

      service.subdomain = nextSubdomain;
      if (nextHostname) {
        service.hostname = nextHostname;
      } else {
        delete service.hostname;
      }
      service.updatedAt = this.now().toISOString();

      return {
        service: this.hydrateServiceRecord(service),
        previousHostname,
        nextHostname,
        ...(activeAllocation
          ? { activeAllocation: sanitizeAllocationForPublic(activeAllocation) }
          : {}),
      };
    });
  }

  /**
   * Reserves initial runtime funds and durably creates a new generation
   * allocation BEFORE any cloud VM create call is dispatched.
   */
  async startService(input: {
    accountId: string;
    serviceId: string;
    idempotencyKey: string;
  }): Promise<DedicatedV1AllocationRecord> {
    const idempKey = scopeKey(
      input.accountId,
      `start:${input.serviceId}`,
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({ serviceId: input.serviceId });

    return await this.store.transaction((state) => {
      const existingIdemp = state.idempotencies.get(idempKey);
      if (existingIdemp) {
        if (existingIdemp.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return structuredClone(
          existingIdemp.response as DedicatedV1AllocationRecord,
        );
      }

      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status !== "active") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      if (service.offer.availabilityStatus === "coming_soon") {
        throw new AccountError(409, "dedicated_region_unavailable");
      }
      if (service.activeAllocationId) {
        const current = state.dedicatedV1Allocations.get(
          service.activeAllocationId,
        );
        if (
          current && current.stage !== "released" && current.stage !== "failed"
        ) {
          throw new AccountError(409, "dedicated_allocation_already_active");
        }
      }

      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const recentWindowFailures = pruneRecentIsoTimestamps(
        service.recentPreReadyFailures,
        nowMs,
        FAILED_START_WINDOW_MS,
      );
      if (recentWindowFailures.length >= MAX_FAILED_STARTS_PER_WINDOW) {
        throw new AccountError(429, "dedicated_start_rate_limited");
      }

      const reserveSeconds = Math.max(
        service.offer.minimumSeconds,
        this.initialReservationSeconds,
      );
      const reserveMinor = checkedMoneyInteger(
        (exactNumerator(service.offer.hourlyMinor, reserveSeconds) + 3599n) /
          3600n,
      );
      const balance = balanceOf(state, input.accountId);
      if (balance.availableMinor < reserveMinor) {
        throw new AccountError(422, "insufficient_balance");
      }

      const nowIso = nowDate.toISOString();
      const leaseExpiresAt = new Date(
        nowDate.getTime() + reserveSeconds * 1000,
      ).toISOString();

      balance.availableMinor -= reserveMinor;
      balance.reservedMinor = checkedMoneyInteger(
        BigInt(balance.reservedMinor) + BigInt(reserveMinor),
      );

      const generation = service.generation + 1;
      const allocationId = this.createId("dalloc");
      const authorizationId = this.createId("auth");
      const shortSuffix = allocationId.replace(/[^a-zA-Z0-9]/g, "").slice(-8);
      const instanceName = `xmcl-d1-g${generation}-${shortSuffix}`
        .toLowerCase();

      state.authorizations.set(authorizationId, {
        authorizationId,
        accountId: input.accountId,
        producerId: "dedicated_v1",
        sourceId: allocationId,
        resource: "server_time",
        unit: "hour",
        expectedQuantity: reserveSeconds,
        settlementIntervalSeconds: reserveSeconds,
        rate: {
          resource: "server_time",
          unit: "hour",
          rateVersion: service.offer.version,
          amountMinorPerUnit: service.offer.hourlyMinor,
          effectiveAt: nowIso,
        },
        reservedMinor: reserveMinor,
        status: "authorized",
        expiresAt: leaseExpiresAt,
        settlementMode: "dedicated_cumulative_v1",
      });

      appendLedger(state, {
        ledgerEntryId: this.createId("ledger"),
        accountId: input.accountId,
        kind: "reservation",
        amount: { currency: this.currency, amountMinor: reserveMinor },
        occurredAt: nowIso,
        referenceId: authorizationId,
      });

      const allocation: DedicatedV1AllocationRecord = {
        allocationId,
        serviceId: service.serviceId,
        accountId: input.accountId,
        generation,
        offer: structuredClone(service.offer),
        stage: "creating",
        desiredState: "running",
        authorizationId,
        reservedMinor: reserveMinor,
        instanceName,
        mcPort: 25565,
        sshPort: 22,
        enrollmentToken: this.createId("enr"),
        enrollmentConsumed: false,
        leaseExpiresAt,
        usage: {
          reachedReadiness: false,
          actualSeconds: 0,
          minimumAdjustmentSeconds: 0,
          exactNumerator: "0",
          denominator: 3600,
          chargedMinor: 0,
          finalized: false,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      service.generation = generation;
      service.activeAllocationId = allocationId;
      service.updatedAt = nowIso;
      state.dedicatedV1Allocations.set(allocationId, allocation);
      const publicAlloc = sanitizeAllocationForPublic(allocation);
      state.idempotencies.set(idempKey, {
        fingerprint,
        response: publicAlloc,
      });
      return structuredClone(publicAlloc);
    });
  }

  /**
   * Marks the active allocation desiredState="stop". Safe even when the
   * customer's available balance is 0 or negative.
   */
  async stopService(input: {
    accountId: string;
    serviceId: string;
    idempotencyKey: string;
  }): Promise<DedicatedV1AllocationRecord> {
    const idempKey = scopeKey(
      input.accountId,
      `stop:${input.serviceId}`,
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({ serviceId: input.serviceId });

    return await this.store.transaction((state) => {
      const existingIdemp = state.idempotencies.get(idempKey);
      if (existingIdemp) {
        if (existingIdemp.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return structuredClone(
          existingIdemp.response as DedicatedV1AllocationRecord,
        );
      }

      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const allocation = service.activeAllocationId
        ? state.dedicatedV1Allocations.get(service.activeAllocationId)
        : undefined;
      if (
        !allocation || allocation.stage === "released" ||
        allocation.stage === "failed"
      ) {
        throw new AccountError(409, "dedicated_no_active_allocation");
      }

      const nowIso = this.now().toISOString();
      allocation.desiredState = "stop";
      if (
        allocation.stage === "ready" ||
        allocation.stage === "enrolled" ||
        allocation.stage === "bootstrapping"
      ) {
        allocation.stage = "stopping";
      }
      allocation.updatedAt = nowIso;
      service.updatedAt = nowIso;

      const publicAlloc = sanitizeAllocationForPublic(allocation);
      state.idempotencies.set(idempKey, {
        fingerprint,
        response: publicAlloc,
      });
      return structuredClone(publicAlloc);
    });
  }

  /** Internal list of all non-terminal allocations (for scheduled orphan & lease sweeper). */
  async listNonTerminalAllocations(): Promise<DedicatedV1AllocationRecord[]> {
    return await this.store.read((state) =>
      [...state.dedicatedV1Allocations.values()]
        .filter((a) => a.stage !== "released" && a.stage !== "failed")
        .map((a) => structuredClone(a))
    );
  }

  /** Marks an active allocation as desiredState="stop" from scheduled lease expiry. */
  async requestStopBySystem(
    allocationId: string,
    reason: string,
  ): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      const nowIso = this.now().toISOString();
      alloc.desiredState = "stop";
      if (
        alloc.stage === "ready" ||
        alloc.stage === "enrolled" ||
        alloc.stage === "bootstrapping"
      ) {
        alloc.stage = "stopping";
      }
      alloc.lastError = reason;
      alloc.updatedAt = nowIso;
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (service) service.updatedAt = nowIso;
      return sanitizeAllocationForPublic(alloc);
    });
  }

  /** Internal read of raw allocation (includes tokens for SSH bootstrap & provider reconciliation). */
  async getAllocationInternal(
    allocationId: string,
  ): Promise<DedicatedV1AllocationRecord | undefined> {
    return await this.store.read((state) => {
      const alloc = state.dedicatedV1Allocations.get(allocationId);
      return alloc ? structuredClone(alloc) : undefined;
    });
  }

  /** Record LightNode create receipt or error after durable startService(). */
  async recordCreateReceipt(input: {
    allocationId: string;
    instanceId?: string;
    createTaskUUID?: string;
    lastError?: string;
  }): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      if (input.instanceId) alloc.instanceId = input.instanceId;
      if (input.createTaskUUID) alloc.createTaskUUID = input.createTaskUUID;
      alloc.lastError = input.lastError;
      alloc.updatedAt = this.now().toISOString();
      return sanitizeAllocationForPublic(alloc);
    });
  }

  /** Record reconciled provider state (IP / RUNNING|STARTED -> bootstrapping, or absent -> released). */
  async recordReconciledProviderState(input: {
    allocationId: string;
    providerFound: boolean;
    instanceId?: string;
    status?: string;
    ip?: string;
  }): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      const nowIso = this.now().toISOString();
      if (!input.providerFound) {
        if (alloc.stage === "releasing") {
          alloc.stage = "released";
          alloc.releasedAt = nowIso;
        }
        alloc.updatedAt = nowIso;
        return sanitizeAllocationForPublic(alloc);
      }
      if (input.instanceId) alloc.instanceId = input.instanceId;
      if (input.ip) alloc.ip = input.ip;
      if (
        alloc.stage === "creating" &&
        (input.status === "RUNNING" || input.status === "STARTED") &&
        input.ip
      ) {
        alloc.stage = "bootstrapping";
        alloc.providerStartedAt ??= nowIso;
      }
      alloc.updatedAt = nowIso;
      return sanitizeAllocationForPublic(alloc);
    });
  }

  /**
   * Resets a `bootstrapping` allocation for a bounded one-time automatic VM replacement
   * after the newly created VM stayed unreachable over SSH past threshold.
   */
  async prepareVmReplacement(input: {
    allocationId: string;
    reason: string;
  }): Promise<{ replaced: boolean; allocation: DedicatedV1AllocationRecord }> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      if (
        alloc.stage !== "bootstrapping" ||
        alloc.usage.reachedReadiness ||
        (alloc.vmReplacementCount ?? 0) >= 1
      ) {
        return { replaced: false, allocation: sanitizeAllocationForPublic(alloc) };
      }
      const nowIso = this.now().toISOString();
      const nextCount = (alloc.vmReplacementCount ?? 0) + 1;
      alloc.vmReplacementCount = nextCount;
      alloc.stage = "creating";
      alloc.instanceId = undefined;
      alloc.createTaskUUID = undefined;
      alloc.ip = undefined;
      alloc.sshHostFingerprint = undefined;
      alloc.sshPinnedAt = undefined;
      alloc.providerStartedAt = undefined;
      const shortSuffix = this.createId("rep").replace(/[^a-zA-Z0-9]/g, "").slice(-8);
      alloc.instanceName = `xmcl-d1-g${alloc.generation}-${shortSuffix}`.toLowerCase();
      alloc.lastError = input.reason;
      alloc.updatedAt = nowIso;
      return { replaced: true, allocation: sanitizeAllocationForPublic(alloc) };
    });
  }

  /** Controlled TOFU host-key pinning: first observed key pins, any later mismatch fails closed. */
  async pinOrVerifySshHostKey(
    allocationId: string,
    fingerprint: string,
  ): Promise<void> {
    await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      const nowIso = this.now().toISOString();
      if (!alloc.sshHostFingerprint) {
        alloc.sshHostFingerprint = fingerprint;
        alloc.sshPinnedAt = nowIso;
        alloc.updatedAt = nowIso;
      } else if (alloc.sshHostFingerprint !== fingerprint) {
        throw new AccountError(
          409,
          "tofu_host_key_mismatch",
          `TOFU_HOST_KEY_MISMATCH: pinned=${alloc.sshHostFingerprint} observed=${fingerprint}`,
        );
      }
    });
  }

  /** Marks an allocation as releasing (refuses before saved unless forceEmergency=true). */
  async beginRelease(input: {
    allocationId: string;
    deleteTaskUUID?: string;
    forceEmergency?: boolean;
  }): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      if (alloc.stage !== "saved" && !input.forceEmergency) {
        throw new AccountError(409, "refuse_release_before_save");
      }
      alloc.stage = "releasing";
      if (input.deleteTaskUUID) alloc.deleteTaskUUID = input.deleteTaskUUID;
      alloc.updatedAt = this.now().toISOString();
      return sanitizeAllocationForPublic(alloc);
    });
  }

    /** Agent outbound one-time enrollment -> exchanges enrollmentToken for scoped agentToken. */
  async enrollAgent(input: {
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
  }): Promise<{
    agentToken: string;
    leaseExpiresAtMs: number;
    canonical?: DedicatedV1CanonicalSnapshot;
    modpack?: DedicatedV1ModpackConfig;
    serverSettings?: DedicatedV1ServerSettings;
    idleAutoStopMinutes: number;
  }> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (
        !alloc ||
        !alloc.instanceId ||
        alloc.instanceId !== input.instanceId ||
        !alloc.enrollmentToken ||
        !safeTokenEqual(alloc.enrollmentToken, input.enrollmentToken)
      ) {
        throw new AccountError(401, "invalid_enrollment");
      }
      if (alloc.enrollmentConsumed) {
        throw new AccountError(409, "enrollment_already_consumed");
      }
      const nowIso = this.now().toISOString();
      alloc.enrollmentConsumed = true;
      alloc.agentToken = this.createId("agtok");
      alloc.stage = "enrolled";
      alloc.updatedAt = nowIso;

      const service = state.dedicatedV1Services.get(alloc.serviceId);
      const mergedSettings: DedicatedV1ServerSettings | undefined =
        service?.serverSettings || service?.modpack
          ? {
            ...(service.modpack?.onlineMode !== undefined
              ? { onlineMode: service.modpack.onlineMode }
              : {}),
            ...(service.modpack?.motd !== undefined
              ? { motd: service.modpack.motd }
              : {}),
            ...(service.modpack?.maxPlayers !== undefined
              ? { maxPlayers: service.modpack.maxPlayers }
              : {}),
            ...(service.modpack?.viewDistance !== undefined
              ? { viewDistance: service.modpack.viewDistance }
              : {}),
            ...(service.modpack?.difficulty !== undefined
              ? { difficulty: service.modpack.difficulty }
              : {}),
            ...(service.modpack?.gamemode !== undefined
              ? { gamemode: service.modpack.gamemode }
              : {}),
            ...(service.modpack?.pvp !== undefined
              ? { pvp: service.modpack.pvp }
              : {}),
            ...(service.modpack?.whitelistEnabled !== undefined
              ? { whitelistEnabled: service.modpack.whitelistEnabled }
              : {}),
            ...(service.serverSettings ?? {}),
          }
          : undefined;
      return {
        agentToken: alloc.agentToken,
        leaseExpiresAtMs: Date.parse(alloc.leaseExpiresAt),
        ...(service?.canonical
          ? { canonical: structuredClone(service.canonical) }
          : {}),
        ...(service?.modpack
          ? { modpack: structuredClone(service.modpack) }
          : {}),
        ...(mergedSettings && Object.keys(mergedSettings).length > 0
          ? { serverSettings: mergedSettings }
          : {}),
        idleAutoStopMinutes: service?.idleAutoStopMinutes ??
          DEFAULT_IDLE_AUTO_STOP_MINUTES,
      };
    });
  }

  async prepareServiceBundleUpload(input: {
    accountId: string;
    serviceId: string;
    sha256: string;
    sizeBytes: number;
    blobPrefix: string;
    blobRegion?: string;
  }): Promise<{
    bundleId: string;
    blobKey: string;
    blobRegion?: string;
    regionCode: string;
  }> {
    if (
      !/^[a-f0-9]{64}$/i.test(input.sha256) ||
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 1
    ) {
      throw new AccountError(422, "invalid_bundle_metadata");
    }
    if (input.sizeBytes > MAX_LEAN_BUNDLE_BYTES) {
      throw new AccountError(422, "bundle_quota_exceeded");
    }
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status !== "active") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      const maxStorageBytes = service.offer.maxStorageGiB * 1024 * 1024 * 1024;
      if (input.sizeBytes > maxStorageBytes) {
        throw new AccountError(422, "storage_quota_exceeded");
      }
      const nowIso = this.now().toISOString();
      const bundleId = this.createId("dbnd");
      const blobKey =
        `${input.blobPrefix}/bundles/${service.serviceId}/${bundleId}.zip`;
      const blobRegion = input.blobRegion?.trim() || undefined;
      service.pendingBundleUpload = {
        bundleId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        sha256: input.sha256.toLowerCase(),
        sizeBytes: input.sizeBytes,
        createdAt: nowIso,
      };
      service.updatedAt = nowIso;
      return {
        bundleId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        regionCode: service.offer.regionCode,
      };
    });
  }

  async getPendingBundleUpload(accountId: string, serviceId: string) {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      return service.pendingBundleUpload
        ? structuredClone(service.pendingBundleUpload)
        : undefined;
    });
  }

  async setServiceModpack(input: {
    accountId: string;
    serviceId: string;
    modpack: DedicatedV1ModpackConfig;
    consumeBundleId?: string;
  }): Promise<DedicatedV1ServiceRecord> {
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status !== "active") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      if (service.activeAllocationId) {
        throw new AccountError(409, "dedicated_service_running");
      }
      service.modpack = structuredClone(input.modpack);
      // Give the user a fresh chance after updating/fixing a broken modpack.
      service.recentPreReadyFailures = [];
      if (
        input.consumeBundleId &&
        service.pendingBundleUpload?.bundleId === input.consumeBundleId
      ) {
        delete service.pendingBundleUpload;
      }
      service.updatedAt = this.now().toISOString();
      return structuredClone(service);
    });
  }

  private findAllocationByAgentToken(
    state: BillingState,
    token: string,
  ): DedicatedV1AllocationRecord {
    const alloc = [...state.dedicatedV1Allocations.values()].find(
      (a) => a.agentToken && safeTokenEqual(a.agentToken, token),
    );
    if (!alloc) throw new AccountError(401, "unauthorized");
    return alloc;
  }

  async markAgentReady(agentToken: string): Promise<{ allocationId: string }> {
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const nowIso = this.now().toISOString();
      alloc.stage = "ready";
      alloc.readyAt ??= nowIso;
      alloc.usage.reachedReadiness = true;
      alloc.lastHeartbeatAt = nowIso;
      alloc.updatedAt = nowIso;
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (service && service.recentPreReadyFailures?.length) {
        service.recentPreReadyFailures = [];
        service.updatedAt = nowIso;
      }
      return { allocationId: alloc.allocationId };
    });
  }

  async agentHeartbeat(
    agentToken: string,
    telemetry?: {
      consoleLines?: readonly string[];
      ackedCommandIds?: readonly string[];
      onlinePlayers?: number;
      onlinePlayerNames?: readonly string[];
      stopReason?: string;
    },
  ): Promise<{
    desiredState: "running" | "stop";
    leaseExpiresAt: number;
    pendingCommands: DedicatedV1PendingCommand[];
    idleAutoStopMinutes: number;
  }> {
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      alloc.lastHeartbeatAt = nowIso;

      // 1. Ingest bounded console lines
      if (telemetry?.consoleLines && telemetry.consoleLines.length > 0) {
        alloc.consoleTail = appendConsoleTail(
          alloc.consoleTail,
          telemetry.consoleLines,
        );
      }

      // 2. Remove acknowledged commands
      if (
        telemetry?.ackedCommandIds &&
        telemetry.ackedCommandIds.length > 0 &&
        alloc.pendingCommands?.length
      ) {
        const acked = new Set(telemetry.ackedCommandIds);
        alloc.pendingCommands = alloc.pendingCommands.filter(
          (c) => !acked.has(c.commandId),
        );
      }

      // 3. Track online players & idleSince
      if (
        typeof telemetry?.onlinePlayers === "number" &&
        Number.isSafeInteger(telemetry.onlinePlayers) &&
        telemetry.onlinePlayers >= 0
      ) {
        alloc.onlinePlayers = telemetry.onlinePlayers;
        if (telemetry.onlinePlayers === 0) {
          alloc.idleSince ??= nowIso;
        } else {
          alloc.idleSince = undefined;
        }
      }
      if (Array.isArray(telemetry?.onlinePlayerNames)) {
        alloc.onlinePlayerNames = telemetry.onlinePlayerNames
          .filter((n): n is string => typeof n === "string" && n.length > 0)
          .slice(0, 100)
          .map((n) => n.slice(0, 64));
      }
      if (typeof telemetry?.stopReason === "string" && telemetry.stopReason.trim()) {
        alloc.stopReason = telemetry.stopReason.trim().slice(0, 120);
      }

      // 4. Rolling lease renewal & reservation top-up (eliminates hard 2-hour cap)
      const leaseMs = Date.parse(alloc.leaseExpiresAt);
      if (
        (alloc.stage === "ready" || alloc.stage === "enrolled") &&
        alloc.desiredState === "running" &&
        Number.isFinite(leaseMs) &&
        leaseMs - nowMs <= LEASE_RENEWAL_THRESHOLD_MS
      ) {
        const topUpMinor = checkedMoneyInteger(
          (exactNumerator(
            alloc.offer.hourlyMinor,
            LEASE_RENEWAL_INCREMENT_SECONDS,
          ) + 3599n) / 3600n,
        );
        const balance = balanceOf(state, alloc.accountId);
        const auth = state.authorizations.get(alloc.authorizationId);
        if (auth && balance.availableMinor >= topUpMinor) {
          balance.availableMinor -= topUpMinor;
          balance.reservedMinor = checkedMoneyInteger(
            BigInt(balance.reservedMinor) + BigInt(topUpMinor),
          );
          auth.reservedMinor = checkedMoneyInteger(
            BigInt(auth.reservedMinor) + BigInt(topUpMinor),
          );
          alloc.reservedMinor = checkedMoneyInteger(
            BigInt(alloc.reservedMinor) + BigInt(topUpMinor),
          );
          const nextLeaseIso = new Date(
            Math.max(leaseMs, nowMs) + LEASE_RENEWAL_INCREMENT_SECONDS * 1000,
          ).toISOString();
          alloc.leaseExpiresAt = nextLeaseIso;
          auth.expiresAt = nextLeaseIso;
          appendLedger(state, {
            ledgerEntryId: this.createId("ledger"),
            accountId: alloc.accountId,
            kind: "reservation",
            amount: { currency: alloc.offer.currency, amountMinor: topUpMinor },
            occurredAt: nowIso,
            referenceId: auth.authorizationId,
          });
        } else {
          // Graceful stop on insufficient balance: never throw 500 or corrupt billing
          alloc.desiredState = "stop";
          alloc.lastError = "insufficient_balance_lease_expired";
          alloc.stopReason = "insufficient_balance_lease_expired";
          alloc.stoppedAt ??= nowIso;
          if (alloc.stage === "ready") {
            alloc.stage = "stopping";
          }
        }
      }

      alloc.updatedAt = nowIso;
      return {
        desiredState: alloc.desiredState,
        leaseExpiresAt: Date.parse(alloc.leaseExpiresAt),
        pendingCommands: structuredClone(alloc.pendingCommands ?? []),
        idleAutoStopMinutes: service?.idleAutoStopMinutes ??
          DEFAULT_IDLE_AUTO_STOP_MINUTES,
      };
    });
  }

  /** Agent reports startup/runtime failure with diagnostic error and recent console lines. */
  async reportAgentFailure(
    agentToken: string,
    input: { error: string; consoleLines?: readonly string[] },
  ): Promise<{ allocationId: string; stage: DedicatedV1AllocationStage }> {
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const nowIso = this.now().toISOString();
      alloc.lastError = sanitizeConsoleLine(input.error || "agent_startup_failed");
      if (input.consoleLines && input.consoleLines.length > 0) {
        alloc.consoleTail = appendConsoleTail(
          alloc.consoleTail,
          input.consoleLines,
        );
      }
      alloc.desiredState = "stop";
      alloc.stopReason = "startup_failed";
      alloc.stoppedAt ??= nowIso;
      if (!alloc.usage.reachedReadiness && alloc.stage !== "released" && alloc.stage !== "failed") {
        alloc.stage = "stopping";
      }
      alloc.updatedAt = nowIso;
      return { allocationId: alloc.allocationId, stage: alloc.stage };
    });
  }

  /** Enqueues a console command for the active running allocation of a service. */
  async enqueueConsoleCommand(input: {
    accountId: string;
    serviceId: string;
    command: string;
  }): Promise<DedicatedV1PendingCommand> {
    if (
      typeof input.command !== "string" ||
      /[\r\n]/.test(input.command)
    ) {
      throw new AccountError(422, "invalid_console_command");
    }
    const trimmed = input.command.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_COMMAND_LENGTH) {
      throw new AccountError(422, "invalid_console_command");
    }
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (!service.activeAllocationId) {
        throw new AccountError(409, "dedicated_no_active_allocation");
      }
      const alloc = state.dedicatedV1Allocations.get(service.activeAllocationId);
      if (!alloc || alloc.stage !== "ready" || alloc.desiredState !== "running") {
        throw new AccountError(409, "dedicated_allocation_not_running");
      }
      const queue = alloc.pendingCommands ?? [];
      if (queue.length >= MAX_PENDING_COMMANDS) {
        throw new AccountError(409, "console_command_queue_full");
      }
      const nowIso = this.now().toISOString();
      const entry: DedicatedV1PendingCommand = {
        commandId: this.createId("cmd"),
        command: trimmed,
        createdAt: nowIso,
      };
      alloc.pendingCommands = [...queue, entry];
      alloc.updatedAt = nowIso;
      return structuredClone(entry);
    });
  }

  /** Returns live console tail, player presence, and status for the service's active allocation. */
  async getServiceConsole(
    accountId: string,
    serviceId: string,
  ): Promise<{
    allocationId: string | null;
    stage: DedicatedV1AllocationStage | "stopped";
    lines: string[];
    onlinePlayers: number;
    onlinePlayerNames: string[];
    lastError?: string;
  }> {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const alloc = service.activeAllocationId
        ? state.dedicatedV1Allocations.get(service.activeAllocationId)
        : undefined;
      if (!alloc) {
        return {
          allocationId: null,
          stage: "stopped" as const,
          lines: [],
          onlinePlayers: 0,
          onlinePlayerNames: [],
        };
      }
      return {
        allocationId: alloc.allocationId,
        stage: alloc.stage,
        lines: [...(alloc.consoleTail ?? [])],
        onlinePlayers: alloc.onlinePlayers ?? 0,
        onlinePlayerNames: [...(alloc.onlinePlayerNames ?? [])],
        ...(alloc.lastError ? { lastError: alloc.lastError } : {}),
      };
    });
  }

  /** Cancels a service (refuses if any active non-terminal allocation exists). */
  async cancelService(input: {
    accountId: string;
    serviceId: string;
  }): Promise<{
    service: DedicatedV1ServiceRecord;
    previousHostname?: string;
  }> {
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.activeAllocationId) {
        const current = state.dedicatedV1Allocations.get(
          service.activeAllocationId,
        );
        if (
          current && current.stage !== "released" && current.stage !== "failed"
        ) {
          throw new AccountError(409, "dedicated_service_running");
        }
      }
      const previousHostname = service.hostname;
      service.status = "cancelled";
      service.updatedAt = this.now().toISOString();
      return {
        service: this.hydrateServiceRecord(service),
        previousHostname,
      };
    });
  }

  /** Updates service metadata (`name`, `idleAutoStopMinutes`) and/or `serverSettings`. */
  async updateServiceSettings(input: {
    accountId: string;
    serviceId: string;
    name?: string;
    idleAutoStopMinutes?: number;
    serverSettings?: Partial<DedicatedV1ServerSettings>;
  }): Promise<DedicatedV1ServiceRecord> {
    let sanitizedName: string | undefined;
    if (input.name !== undefined) {
      sanitizedName = input.name.trim();
      if (sanitizedName.length < 1 || sanitizedName.length > 64) {
        throw new AccountError(422, "dedicated_invalid_service_name");
      }
    }
    if (input.idleAutoStopMinutes !== undefined) {
      if (
        typeof input.idleAutoStopMinutes !== "number" ||
        !Number.isSafeInteger(input.idleAutoStopMinutes) ||
        input.idleAutoStopMinutes < 0 ||
        input.idleAutoStopMinutes > 1440
      ) {
        throw new AccountError(422, "invalid_idle_auto_stop_minutes");
      }
    }
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status === "cancelled") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      const sanitizedSettings = input.serverSettings
        ? sanitizeServerSettings(input.serverSettings, service.offer)
        : undefined;
      if (sanitizedName !== undefined) {
        service.name = sanitizedName;
      }
      if (input.idleAutoStopMinutes !== undefined) {
        service.idleAutoStopMinutes = input.idleAutoStopMinutes;
      }
      if (sanitizedSettings) {
        service.serverSettings = {
          ...(service.serverSettings ?? {}),
          ...sanitizedSettings,
        };
      }
      service.updatedAt = this.now().toISOString();
      return this.hydrateServiceRecord(service);
    });
  }

  /**
   * Enforces the per-service 24h world snapshot download egress rate limit
   * (`MAX_WORLD_DOWNLOADS_PER_DAY`) and records the new download timestamp.
   */
  async recordWorldDownload(
    accountId: string,
    serviceId: string,
  ): Promise<{ remaining: number }> {
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      const recent = pruneRecentIsoTimestamps(
        service.recentWorldDownloads,
        nowMs,
        WORLD_DOWNLOAD_WINDOW_MS,
      );
      if (recent.length >= MAX_WORLD_DOWNLOADS_PER_DAY) {
        throw new AccountError(429, "world_download_rate_limited");
      }
      recent.push(nowIso);
      service.recentWorldDownloads = recent;
      service.updatedAt = nowIso;
      return { remaining: MAX_WORLD_DOWNLOADS_PER_DAY - recent.length };
    });
  }

  /** Resets the service's canonical world snapshot so next start generates a fresh world. */
  async resetServiceWorld(input: {
    accountId: string;
    serviceId: string;
  }): Promise<DedicatedV1ServiceRecord> {
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status !== "active") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      if (service.activeAllocationId) {
        const current = state.dedicatedV1Allocations.get(
          service.activeAllocationId,
        );
        if (
          current && current.stage !== "released" && current.stage !== "failed"
        ) {
          throw new AccountError(409, "dedicated_service_running");
        }
      }
      delete service.canonical;
      service.updatedAt = this.now().toISOString();
      return this.hydrateServiceRecord(service);
    });
  }

  /**
   * Monthly period renewal hook for cron: idempotently renews active/past_due services
   * whose `currentPeriodEndsAt <= now`. Charges monthly base fee if balance suffices
   * (restoring `past_due -> active`), otherwise marks `past_due` (blocking new starts
   * without deleting saved worlds).
   */
  async renewDueServices(now: Date = this.now()): Promise<{
    examined: number;
    renewed: string[];
    markedPastDue: string[];
  }> {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    return await this.store.transaction((state) => {
      let examined = 0;
      const renewed: string[] = [];
      const markedPastDue: string[] = [];

      for (const service of state.dedicatedV1Services.values()) {
        if (service.status === "cancelled") continue;
        const periodEndMs = Date.parse(service.currentPeriodEndsAt);
        if (!Number.isFinite(periodEndMs) || periodEndMs > nowMs) continue;
        examined++;

        const periodKey = scopeKey(
          service.accountId,
          `monthly_renew:${service.serviceId}`,
          service.currentPeriodEndsAt,
        );
        if (state.idempotencies.has(periodKey)) continue;

        const balance = balanceOf(state, service.accountId);
        if (balance.availableMinor >= service.offer.monthlyBaseMinor) {
          balance.availableMinor -= service.offer.monthlyBaseMinor;
          const nextStart = new Date(periodEndMs);
          const nextEnd = addCalendarMonth(nextStart);
          service.currentPeriodStartedAt = nextStart.toISOString();
          service.currentPeriodEndsAt = nextEnd.toISOString();
          service.status = "active";
          service.updatedAt = nowIso;

          appendLedger(state, {
            ledgerEntryId: this.createId("ledger"),
            accountId: service.accountId,
            kind: "dedicated_base_fee",
            amount: {
              currency: service.offer.currency,
              amountMinor: service.offer.monthlyBaseMinor,
            },
            occurredAt: nowIso,
            referenceId: service.serviceId,
          });
          state.idempotencies.set(periodKey, {
            fingerprint: service.currentPeriodEndsAt,
            response: { renewed: true, periodEndsAt: service.currentPeriodEndsAt },
          });
          renewed.push(service.serviceId);
        } else {
          if (service.status !== "past_due") {
            service.status = "past_due";
            service.updatedAt = nowIso;
          }
          markedPastDue.push(service.serviceId);
        }
      }

      return { examined, renewed, markedPastDue };
    });
  }

  async prepareAgentSnapshot(input: {
    agentToken: string;
    sha256: string;
    sizeBytes: number;
    blobPrefix: string;
    resolveBlobRegion?: (regionCode: string) => string | undefined;
  }): Promise<{
    revisionId: string;
    blobKey: string;
    blobRegion?: string;
    regionCode: string;
    allocationId: string;
    serviceId: string;
  }> {
    if (
      !/^[a-f0-9]{64}$/.test(input.sha256) ||
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 1
    ) {
      throw new AccountError(400, "invalid_snapshot_metadata");
    }
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, input.agentToken);
      const maxStorageBytes = alloc.offer.maxStorageGiB * 1024 * 1024 * 1024;
      if (input.sizeBytes > maxStorageBytes) {
        throw new AccountError(422, "storage_quota_exceeded");
      }
      const nowIso = this.now().toISOString();
      const revisionId = this.createId(`rev_g${alloc.generation}`);
      const blobKey =
        `${input.blobPrefix}/worlds/${alloc.serviceId}/${revisionId}.tar.gz`;
      const blobRegion = input.resolveBlobRegion
        ? input.resolveBlobRegion(alloc.offer.regionCode)?.trim() || undefined
        : undefined;
      alloc.pendingUpload = {
        revisionId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        createdAt: nowIso,
      };
      alloc.updatedAt = nowIso;
      return {
        revisionId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        regionCode: alloc.offer.regionCode,
        allocationId: alloc.allocationId,
        serviceId: alloc.serviceId,
      };
    });
  }

  /**
   * Manifest-last snapshot commit: verifies metadata against pendingUpload,
   * delegates exact Azure Blob byte/SHA-256 verification outside the transaction,
   * then atomically promotes `service.canonical` and transitions stage -> "saved".
   */
  async commitAgentSnapshot(input: {
    agentToken: string;
    revisionId: string;
    sha256: string;
    sizeBytes: number;
    verifyBlobExact: (target: {
      key: string;
      blobRegion?: string;
      sha256: string;
      sizeBytes: number;
    }) => Promise<boolean>;
  }): Promise<{
    canonicalRevisionId: string;
    allocationId: string;
    serviceId: string;
  }> {
    // 1. Read pending upload outside lock before network I/O
    const preflight = await this.store.read((state) => {
      const alloc = this.findAllocationByAgentToken(state, input.agentToken);
      const pending = alloc.pendingUpload;
      if (!pending || pending.revisionId !== input.revisionId) {
        throw new AccountError(409, "snapshot_pending_not_found");
      }
      if (
        pending.sha256 !== input.sha256 ||
        pending.sizeBytes !== input.sizeBytes
      ) {
        throw new AccountError(409, "snapshot_metadata_mismatch");
      }
      return {
        allocationId: alloc.allocationId,
        serviceId: alloc.serviceId,
        pending: structuredClone(pending),
      };
    });

    // 2. Streaming SHA-256 verification of Azure Blob bytes BEFORE committing canonical pointer
    const verified = await input.verifyBlobExact({
      key: preflight.pending.blobKey,
      ...(preflight.pending.blobRegion
        ? { blobRegion: preflight.pending.blobRegion }
        : {}),
      sha256: preflight.pending.sha256,
      sizeBytes: preflight.pending.sizeBytes,
    });
    if (!verified) {
      throw new AccountError(409, "snapshot_blob_verification_failed");
    }

    // 3. Atomic commit in MongoBillingStore
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, input.agentToken);
      const pending = alloc.pendingUpload;
      if (
        !pending ||
        pending.revisionId !== preflight.pending.revisionId ||
        pending.sha256 !== preflight.pending.sha256 ||
        pending.sizeBytes !== preflight.pending.sizeBytes
      ) {
        throw new AccountError(409, "snapshot_pending_not_found");
      }
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (!service) throw new AccountError(404, "dedicated_service_not_found");

      const nowIso = this.now().toISOString();
      service.canonical = {
        revisionId: pending.revisionId,
        allocationId: alloc.allocationId,
        generation: alloc.generation,
        blobKey: pending.blobKey,
        ...(pending.blobRegion ? { blobRegion: pending.blobRegion } : {}),
        sha256: pending.sha256,
        sizeBytes: pending.sizeBytes,
        committedAt: nowIso,
      };
      service.updatedAt = nowIso;

      alloc.pendingUpload = undefined;
      alloc.savedRevisionId = pending.revisionId;
      alloc.stage = "saved";
      alloc.stoppedAt ??= nowIso;
      alloc.updatedAt = nowIso;

      return {
        canonicalRevisionId: pending.revisionId,
        allocationId: alloc.allocationId,
        serviceId: alloc.serviceId,
      };
    });
  }

  /**
   * Finalizes cumulative integer/rational minor-unit runtime settlement and
   * releases any unused reservation back to available balance.
   *
   * - If `reachedReadiness === false` (failed/cancelled start): charges 0 and
   *   refunds 100% of reserved funds.
   * - If `reachedReadiness === true`: applies the 1-hour cold-start minimum,
   *   then exact seconds thereafter, using cumulative half-up rounding across
   *   the account's dedicated accrual scope.
   */
  async finalizeAllocation(input: {
    allocationId: string;
    reachedReadiness: boolean;
    actualSeconds: number;
    terminalStage: "released" | "failed";
  }): Promise<{
    allocation: DedicatedV1AllocationRecord;
    charged: Money;
    releasedReservation: Money;
  }> {
    requireNonNegativeSafeInteger(input.actualSeconds, "invalid_duration");

    return await this.store.transaction((state) => {
      const allocation = state.dedicatedV1Allocations.get(input.allocationId);
      if (!allocation) {
        throw new AccountError(404, "dedicated_allocation_not_found");
      }
      const nowIso = this.now().toISOString();
      if (allocation.usage.finalized) {
        return {
          allocation: structuredClone(allocation),
          charged: {
            currency: allocation.offer.currency,
            amountMinor: allocation.usage.chargedMinor,
          },
          releasedReservation: {
            currency: allocation.offer.currency,
            amountMinor: 0,
          },
        };
      }

      const auth = state.authorizations.get(allocation.authorizationId);
      if (!auth || auth.settlementMode !== "dedicated_cumulative_v1") {
        throw new AccountError(409, "reservation_state_conflict");
      }
      const balance = balanceOf(state, allocation.accountId);

      const reached = input.reachedReadiness;
      const actualSeconds = reached ? input.actualSeconds : 0;
      const minAdj = reached
        ? Math.max(0, allocation.offer.minimumSeconds - actualSeconds)
        : 0;
      const billableSeconds = actualSeconds + minAdj;
      const targetNum = exactNumerator(
        allocation.offer.hourlyMinor,
        billableSeconds,
      );

      const accrualKey = stableFingerprint([
        allocation.accountId,
        allocation.offer.currency,
      ]);
      const accrual = state.dedicatedV1Accruals.get(accrualKey) ?? {
        numerator: "0",
        settledMinor: 0,
      };
      const cumulativeNum = BigInt(accrual.numerator) + targetNum;
      const cumulativeRounded = checkedMoneyInteger(
        (cumulativeNum + 1800n) / 3600n,
      );
      const chargeMinor = checkedMoneyInteger(
        BigInt(cumulativeRounded) - BigInt(accrual.settledMinor) -
          BigInt(allocation.usage.chargedMinor),
      );

      let extraFromAvailableMinor = 0;
      let settledChargeMinor = chargeMinor;
      let unusedMinor = 0;

      if (chargeMinor > auth.reservedMinor) {
        // Graceful shutdown/saving may slightly exceed reservedMinor (e.g. 2h + 2 min).
        // Settle the excess from available balance (capped at available) so VM release
        // is never blocked by 409 reservation_exhausted, while preserving strict ledger invariants.
        const deficitMinor = chargeMinor - auth.reservedMinor;
        extraFromAvailableMinor = Math.min(balance.availableMinor, deficitMinor);
        balance.availableMinor -= extraFromAvailableMinor;
        settledChargeMinor = auth.reservedMinor + extraFromAvailableMinor;
        unusedMinor = 0;
      } else {
        unusedMinor = auth.reservedMinor - chargeMinor;
      }

      balance.reservedMinor = checkedMoneyInteger(
        BigInt(balance.reservedMinor) - BigInt(auth.reservedMinor),
      );
      balance.availableMinor += unusedMinor;

      if (settledChargeMinor > 0) {
        appendLedger(state, {
          ledgerEntryId: this.createId("ledger"),
          accountId: allocation.accountId,
          kind: "dedicated_runtime_fee",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: settledChargeMinor,
          },
          occurredAt: nowIso,
          referenceId: allocation.allocationId,
          dedicatedUsage: {
            allocationId: allocation.allocationId,
            actualSeconds,
            minimumAdjustmentSeconds: minAdj,
            exactNumerator: targetNum.toString(),
            denominator: 3600,
          },
        });
      }

      if (unusedMinor > 0) {
        appendLedger(state, {
          ledgerEntryId: this.createId("ledger"),
          accountId: allocation.accountId,
          kind: "reservation_release",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: unusedMinor,
          },
          occurredAt: nowIso,
          referenceId: auth.authorizationId,
        });
      }

      auth.reservedMinor = 0;
      auth.status = "released";
      auth.settledAt = nowIso;

      state.dedicatedV1Accruals.set(accrualKey, {
        numerator: cumulativeNum.toString(),
        settledMinor: accrual.settledMinor + settledChargeMinor,
      });

      allocation.usage = {
        reachedReadiness: reached,
        actualSeconds,
        minimumAdjustmentSeconds: minAdj,
        exactNumerator: targetNum.toString(),
        denominator: 3600,
        chargedMinor: allocation.usage.chargedMinor + settledChargeMinor,
        finalized: true,
      };
      allocation.reservedMinor = 0;
      allocation.stage = input.terminalStage;
      allocation.releasedAt = nowIso;
      allocation.updatedAt = nowIso;

      const service = state.dedicatedV1Services.get(allocation.serviceId);
      if (service) {
        if (service.activeAllocationId === allocation.allocationId) {
          service.activeAllocationId = undefined;
          service.updatedAt = nowIso;
        }
        if (!reached || input.terminalStage === "failed") {
          const nowMs = Date.parse(nowIso);
          const recent = pruneRecentIsoTimestamps(
            service.recentPreReadyFailures,
            nowMs,
            PRE_READY_FAILURE_RETENTION_MS,
            MAX_RECENT_PRE_READY_FAILURES - 1,
          );
          recent.push(nowIso);
          service.recentPreReadyFailures = recent;
          service.updatedAt = nowIso;
        }
      }

      return {
        allocation: structuredClone(allocation),
        charged: {
          currency: allocation.offer.currency,
          amountMinor: settledChargeMinor,
        },
        releasedReservation: {
          currency: allocation.offer.currency,
          amountMinor: unusedMinor,
        },
      };
    });
  }
}

