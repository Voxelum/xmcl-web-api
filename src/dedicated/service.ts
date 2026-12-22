import { lodge } from "../lodgeEvents.ts";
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
  DEFAULT_GRACE_MAX_DEBT_MINOR,
  DEFAULT_GRACE_PERIOD_MINUTES,
  DEFAULT_IDLE_AUTO_STOP_MINUTES,
  DEFAULT_PAST_DUE_RECLAIM_MS,
  FAILED_START_WINDOW_MS,
  LEASE_RENEWAL_INCREMENT_SECONDS,
  LEASE_RENEWAL_THRESHOLD_MS,
  MAX_COMMAND_LENGTH,
  MAX_FAILED_STARTS_PER_WINDOW,
  MAX_LEAN_BUNDLE_BYTES,
  MAX_PENDING_COMMANDS,
  MAX_RECENT_PRE_READY_FAILURES,
  MAX_WORLD_DOWNLOADS_PER_DAY,
  MAX_WORLD_UPLOADS_PER_WINDOW,
  PRE_READY_FAILURE_RETENTION_MS,
  WORLD_DOWNLOAD_WINDOW_MS,
  WORLD_UPLOAD_WINDOW_MS,
  appendConsoleTail,
  pruneRecentIsoTimestamps,
  sanitizeConsoleLine,
  sanitizeDiagnosticsInput,
  sanitizeServerSettings,
  tierLimitsForOffer,
  type DedicatedV1DiagnosticFile,
  type DedicatedV1DiagnosticsSnapshot,
} from "./settings.ts";
export type {
  DedicatedV1DiagnosticFile,
  DedicatedV1DiagnosticsSnapshot,
} from "./settings.ts";
import {
  addCalendarMonth,
  appendLedger,
  appendPoolLedger,
  balanceOf,
  checkedMoneyInteger,
  exactNumerator,
  poolBalanceOf,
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

export interface DedicatedV1PendingWorldUpload {
  uploadId: string;
  blobKey: string;
  blobRegion?: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface DedicatedV1ServiceFundingSummary {
  poolAvailableMinor: number;
  poolReservedMinor: number;
  currency: string;
  estimatedHoursFromPool: number;
  shareCode?: string;
  shareEnabled: boolean;
  totalContributedMinor: number;
  contributionCount: number;
}

export interface DedicatedV1ServiceRecord {
  serviceId: string;
  accountId: string;
  name: string;
  subdomain?: string;
  hostname?: string;
  dnsCleanupLabel?: string;
  offer: DedicatedV1Offer;
  status: DedicatedV1ServiceStatus;
  generation: number;
  activeAllocationId?: string;
  canonical?: DedicatedV1CanonicalSnapshot;
  previousCanonical?: DedicatedV1CanonicalSnapshot;
  recoverySnapshot?: DedicatedV1CanonicalSnapshot;
  lastRecoverySelection?: { generation: number; revisionId: string; selectedAt: string };
  saveStatus?: "saving" | "saved" | "recovery_required";
  modpack?: DedicatedV1ModpackConfig;
  serverSettings?: DedicatedV1ServerSettings;
  /** Idle auto-stop timeout in minutes (default 20; 0 disables). */
  idleAutoStopMinutes?: number;
  pendingBundleUpload?: DedicatedV1PendingBundleUpload;
  pendingWorldUpload?: DedicatedV1PendingWorldUpload;
  /** Recent ISO timestamps of pre-ready failed starts (within 24h, capped at 10) for anti-abuse cooldown. */
  recentPreReadyFailures?: string[];
  /** Recent ISO timestamps of world snapshot downloads (within 24h) for egress rate limiting. */
  recentWorldDownloads?: string[];
  /** Recent ISO timestamps of world archive upload prepares (within 60m) for rate limiting. */
  recentWorldUploads?: string[];
  /** Bounded unpaid grace debt in minor units (settled on next top-up/start). */
  graceDebtMinor?: number;
  /** ISO timestamp when this service first entered `past_due` status (cleared on renewal). */
  pastDueSince?: string;
  /** Hydrated server-exclusive friend funding pool summary (not persisted on record). */
  funding?: DedicatedV1ServiceFundingSummary;
  /** Most recent persisted crash/failure diagnostics snapshot (survives allocation release). */
  lastDiagnostics?: DedicatedV1DiagnosticsSnapshot;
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
  recoveryOnly?: boolean;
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
  savedSnapshot?: DedicatedV1CanonicalSnapshot;
  recoveryOnly?: boolean;
  /** Compute and world remain fenced; usage can already be settled. */
  quarantinedAt?: string;
  startupFailed?: boolean;
  /** Authorized in the DB before any provider delete. */
  releaseIntent?: "saved" | "unused_startup";
  lastError?: string;
  lastHeartbeatAt?: string;
  leaseExpiresAt: string;
  /** Low-balance grace period start ISO timestamp. */
  graceStartedAt?: string;
  /** Low-balance grace period expiry ISO timestamp. */
  graceExpiresAt?: string;
  /** Deduplicated grace warning milestones already enqueued (e.g. "start", "10m", "5m", "1m"). */
  graceWarningsSent?: string[];
  /** Bounded unpaid overage incurred during grace. */
  graceDebtMinor?: number;
  /** Bounded rolling tail of recent Minecraft console lines (max 120). */
  consoleTail?: string[];
  /** Bounded crash/exit diagnostics snapshot reported by the agent or orchestrator. */
  diagnostics?: DedicatedV1DiagnosticsSnapshot;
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
  /** Grace period duration in milliseconds (default: 20 minutes; 0 disables). */
  gracePeriodMs?: number;
  /** Max bounded unpaid grace debt in minor units (default: 50 = $0.50). */
  graceMaxDebtMinor?: number;
  /** How long a `past_due` service may remain unpaid before automatic cancellation & subdomain release (default: 14 days; 0 disables). */
  pastDueReclaimMs?: number;
}


export class DedicatedRentalV1Service {
  private readonly currency: string;
  private readonly offers: readonly DedicatedV1Offer[];
  private readonly now: () => Date;
  private readonly createId: (prefix: string) => string;
  private readonly initialReservationSeconds: number;
  private readonly dnsBaseDomain?: string;
  private readonly gracePeriodMs: number;
  private readonly graceMaxDebtMinor: number;
  private readonly pastDueReclaimMs: number;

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
    this.gracePeriodMs = options.gracePeriodMs ??
      DEFAULT_GRACE_PERIOD_MINUTES * 60 * 1000;
    this.graceMaxDebtMinor = options.graceMaxDebtMinor ??
      DEFAULT_GRACE_MAX_DEBT_MINOR;
    this.pastDueReclaimMs = options.pastDueReclaimMs ??
      DEFAULT_PAST_DUE_RECLAIM_MS;
  }

  private buildFundingSummary(
    state: BillingState,
    service: DedicatedV1ServiceRecord,
  ): DedicatedV1ServiceFundingSummary {
    const pool = state.dedicatedPoolBalances.get(service.serviceId) ?? {
      availableMinor: 0,
      reservedMinor: 0,
    };
    const link = state.dedicatedFundingLinks.get(service.serviceId);
    const hourlyMinor = Math.max(1, service.offer.hourlyMinor);
    const estimatedHoursFromPool = Math.round(
      (pool.availableMinor / hourlyMinor) * 10,
    ) / 10;
    return {
      poolAvailableMinor: pool.availableMinor,
      poolReservedMinor: pool.reservedMinor,
      currency: service.offer.currency,
      estimatedHoursFromPool,
      ...(link?.enabled ? { shareCode: link.shareCode } : {}),
      shareEnabled: Boolean(link?.enabled),
      totalContributedMinor: link?.totalContributedMinor ?? 0,
      contributionCount: link?.contributionCount ?? 0,
    };
  }

  private hydrateServiceRecord(
    service: DedicatedV1ServiceRecord,
    state?: BillingState,
  ): DedicatedV1ServiceRecord {
    const cloned = structuredClone(service);
    delete cloned.dnsCleanupLabel;
    if (cloned.subdomain && this.dnsBaseDomain) {
      cloned.hostname = buildServiceHostname(
        cloned.subdomain,
        this.dnsBaseDomain,
      );
    }
    if (state) {
      cloned.funding = this.buildFundingSummary(state, service);
    }
    return cloned;
  }

  private assertSubdomainAvailable(
    state: BillingState,
    subdomain: string,
    excludeServiceId?: string,
  ) {
    for (const existing of state.dedicatedV1Services.values()) {
      // A provider request can outlive cancellation, rename or finalization.
      if (existing.dnsCleanupLabel === subdomain) {
        throw new AccountError(409, "subdomain_taken");
      }
      if (existing.serviceId === excludeServiceId) continue;
      if (existing.status === "cancelled") continue;
      if (existing.subdomain === subdomain) {
        throw new AccountError(409, "subdomain_taken");
      }
    }
  }

  // Persist the reservation across workers; never expire it on a timer while
  // an old hostname-only DELETE could still be in flight.
  async beginDnsCleanup(serviceId: string, allocationId: string) {
    return await this.store.transaction((state) => {
      const owner = state.dedicatedV1Services.get(serviceId);
      if (!owner?.subdomain || owner.status === "cancelled" ||
        owner.activeAllocationId !== allocationId) return;
      const hostname = this.hydrateServiceRecord(owner).hostname;
      if (!hostname || !hostname.startsWith(`${owner.subdomain}.`)) return;
      // A release retry can settle compute independently. Never issue a
      // second DELETE or clear the original caller's reservation.
      if (owner.dnsCleanupLabel) return;
      this.assertSubdomainAvailable(state, owner.subdomain, serviceId);
      owner.dnsCleanupLabel = owner.subdomain;
      return hostname;
    });
  }

  async finishDnsCleanup(serviceId: string) {
    await this.store.transaction((state) => {
      const owner = state.dedicatedV1Services.get(serviceId);
      if (owner) delete owner.dnsCleanupLabel;
    });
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
            ...this.hydrateServiceRecord(service, state),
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
        service: this.hydrateServiceRecord(service, state),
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
      return service ? this.hydrateServiceRecord(service, state) : undefined;
    });
  }

  /**
   * Validates create-service parameters (offer, availability, name, subdomain)
   * BEFORE creating a Waffo Starter Pack checkout session.
   */
  async validateCreateInput(input: {
    offerId: string;
    offerVersion: number;
    name?: string;
    subdomain?: string;
  }): Promise<{
    offer: DedicatedV1Offer;
    name: string;
    subdomain?: string;
  }> {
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
    if (subdomain) {
      await this.store.read((state) => {
        this.assertSubdomainAvailable(state, subdomain);
      });
    }
    return {
      offer: structuredClone(offer),
      name,
      ...(subdomain ? { subdomain } : {}),
    };
  }

  async fulfillStarterPack(input: {
    orderId: string;
    accountId: string;
    offerId: string;
    offerVersion: number;
    name?: string;
    subdomain?: string;
  }): Promise<{ status: "fulfilled"; serviceId: string } | { status: "failed"; errorCode: string }> {
    const idempotencyKey = `starter_pack:${input.orderId}`;
    try {
      const created = await this.createService({
        accountId: input.accountId,
        offerId: input.offerId,
        offerVersion: input.offerVersion,
        name: input.name,
        subdomain: input.subdomain,
        idempotencyKey,
      });
      return { status: "fulfilled", serviceId: created.serviceId };
    } catch (error) {
      if (
        error instanceof AccountError &&
        error.code === "subdomain_taken" &&
        input.subdomain
      ) {
        try {
          const created = await this.createService({
            accountId: input.accountId,
            offerId: input.offerId,
            offerVersion: input.offerVersion,
            name: input.name,
            idempotencyKey: `${idempotencyKey}:no_subdomain`,
          });
          return { status: "fulfilled", serviceId: created.serviceId };
        } catch (retryError) {
          return {
            status: "failed",
            errorCode: retryError instanceof AccountError
              ? retryError.code
              : "starter_pack_fulfillment_failed",
          };
        }
      }
      return {
        status: "failed",
        errorCode: error instanceof AccountError
          ? error.code
          : "starter_pack_fulfillment_failed",
      };
    }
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

    let created = false;
    const result = await this.store.transaction((state) => {
      created = false;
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
      created = true;
      return this.hydrateServiceRecord(record);
    });
    if (created) lodge("service_created", { service: result.serviceId });
    return result;
  }

  async updateServiceSubdomain(input: {
    reserveDnsCleanup?: boolean;
    accountId: string;
    serviceId: string;
    subdomain: string;
  }): Promise<{
    service: DedicatedV1ServiceRecord;
    cleanupReserved?: boolean;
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

      const cleanupReserved = Boolean(input.reserveDnsCleanup && activeAllocation?.ip &&
        service.subdomain && previousHostname?.startsWith(`${service.subdomain}.`) &&
        ["bootstrapping", "enrolled", "ready"].includes(activeAllocation.stage));
      if (service.dnsCleanupLabel) throw new AccountError(409, "dns_cleanup_pending");
      if (cleanupReserved && service.subdomain) {
        this.assertSubdomainAvailable(state, service.subdomain, service.serviceId);
        service.dnsCleanupLabel = service.subdomain;
      }
      service.subdomain = nextSubdomain;
      if (nextHostname) {
        service.hostname = nextHostname;
      } else {
        delete service.hostname;
      }
      service.updatedAt = this.now().toISOString();

      return {
        service: this.hydrateServiceRecord(service),
        cleanupReserved,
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
      if (service.dnsCleanupLabel) throw new AccountError(409, "dns_cleanup_pending");
      if (service.saveStatus === "recovery_required" || service.saveStatus === "saving") {
        throw new AccountError(409, "dedicated_world_recovery_required");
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
      const pool = poolBalanceOf(state, service.serviceId);
      if (pool.availableMinor + balance.availableMinor < reserveMinor) {
        throw new AccountError(422, "insufficient_balance");
      }

      const nowIso = nowDate.toISOString();
      const leaseExpiresAt = new Date(
        nowDate.getTime() + reserveSeconds * 1000,
      ).toISOString();

      const poolTake = Math.min(pool.availableMinor, reserveMinor);
      const walletTake = reserveMinor - poolTake;
      if (poolTake > 0) {
        pool.availableMinor -= poolTake;
        pool.reservedMinor = checkedMoneyInteger(
          BigInt(pool.reservedMinor) + BigInt(poolTake),
        );
      }
      if (walletTake > 0) {
        balance.availableMinor -= walletTake;
        balance.reservedMinor = checkedMoneyInteger(
          BigInt(balance.reservedMinor) + BigInt(walletTake),
        );
      }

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
        poolReservedMinor: poolTake,
        walletReservedMinor: walletTake,
        status: "authorized",
        expiresAt: leaseExpiresAt,
        settlementMode: "dedicated_cumulative_v1",
      });

      if (poolTake > 0) {
        appendPoolLedger(state, {
          ledgerEntryId: this.createId("pledger"),
          serviceId: service.serviceId,
          kind: "dedicated_pool_reservation",
          amount: { currency: this.currency, amountMinor: poolTake },
          occurredAt: nowIso,
          referenceId: authorizationId,
        });
      }
      if (walletTake > 0) {
        appendLedger(state, {
          ledgerEntryId: this.createId("ledger"),
          accountId: input.accountId,
          kind: "reservation",
          amount: { currency: this.currency, amountMinor: walletTake },
          occurredAt: nowIso,
          referenceId: authorizationId,
        });
      }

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
      delete service.pendingWorldUpload; // An earlier manual upload cannot supersede this generation.
      delete service.saveStatus;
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
    generation?: number;
    idempotencyKey: string;
  }): Promise<DedicatedV1AllocationRecord> {
    const idempKey = scopeKey(
      input.accountId,
      `stop:${input.serviceId}`,
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({
      serviceId: input.serviceId,
      ...(input.generation === undefined ? {} : { generation: input.generation }),
    });

    const replay = (state: BillingState) => {
      const existingIdemp = state.idempotencies.get(idempKey);
      if (existingIdemp) {
        if (existingIdemp.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return structuredClone(
          existingIdemp.response as DedicatedV1AllocationRecord,
        );
      }

    };

    const commit = (state: BillingState) => {
      const previous = replay(state);
      if (previous) return previous;
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (input.generation !== undefined && service.generation !== input.generation) {
        throw new AccountError(409, "stale_allocation");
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

      this.currentOwner(state, allocation);
      if (allocation.stage !== "stopping" || !allocation.stoppedAt || allocation.desiredState !== "stop") {
        this.markStopping(state, allocation, this.now().toISOString());
      }

      const publicAlloc = sanitizeAllocationForPublic(allocation);
      state.idempotencies.set(idempKey, {
        fingerprint,
        response: publicAlloc,
      });
      return structuredClone(publicAlloc);
    };
    try {
      return await this.store.transaction(commit);
    } catch (error) {
      if (error instanceof AccountError) throw error;
      // Unknown commit outcome: verify only the durable receipt, never re-target a new run.
      const receipt = await this.store.read(replay).catch(() => undefined);
      if (!receipt) throw error;
      return receipt;
    }
  }

  /** Internal list of all non-terminal allocations (for scheduled orphan & lease sweeper). */
  async listNonTerminalAllocations(): Promise<DedicatedV1AllocationRecord[]> {
    return await this.store.read((state) =>
      [...state.dedicatedV1Allocations.values()]
        .filter((a) => a.stage !== "released" && a.stage !== "failed")
        .map((a) => structuredClone(a))
    );
  }

  private currentOwner(state: BillingState, alloc: DedicatedV1AllocationRecord) {
    const service = state.dedicatedV1Services.get(alloc.serviceId);
    if (!service || service.activeAllocationId !== alloc.allocationId ||
      service.generation !== alloc.generation || alloc.stage === "released" || alloc.stage === "failed") {
      throw new AccountError(409, "stale_allocation");
    }
    return service;
  }

  /** Freeze the first billable cutoff, independently of save, DELETE and reconciliation. */
  private markStopping(state: BillingState, alloc: DedicatedV1AllocationRecord, nowIso: string) {
    const service = this.currentOwner(state, alloc);
    if (alloc.stage === "saved" || alloc.stage === "releasing") return;
    alloc.desiredState = "stop";
    alloc.stoppedAt ??= nowIso;
    alloc.stage = "stopping";
    alloc.updatedAt = nowIso;
    if (alloc.usage.reachedReadiness || alloc.enrollmentConsumed) {
      if (service.saveStatus !== "recovery_required") service.saveStatus = "saving";
    }
    service.updatedAt = nowIso;
  }

  async reportAgentStopping(agentToken: string, reason: string, saveFailed = false) {
    const failure = await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const service = this.currentOwner(state, alloc);
      if (alloc.stage === "saved" || alloc.stage === "releasing") return;
      this.markStopping(state, alloc, this.now().toISOString());
      alloc.stopReason ??= sanitizeConsoleLine(reason).slice(0, 120);
      if (reason === "process_exited") alloc.recoveryOnly = true;
      if (saveFailed) {
        service.saveStatus = "recovery_required";
        alloc.lastError = "snapshot_save_failed";
        return { service: service.serviceId, run: alloc.allocationId };
      }
    });
    if (failure) lodge("snapshot_save_failed", failure);
    return { ok: true };
  }

  async requestStopBySystem(
    allocationId: string,
    reason: string,
    observed?: DedicatedV1AllocationRecord,
  ): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      this.currentOwner(state, alloc);
      // A successful heartbeat/renewal or save can race a stale scheduled scan.
      if (observed && (alloc.stage !== observed.stage ||
        (reason === "heartbeat_lost" && alloc.lastHeartbeatAt !== observed.lastHeartbeatAt) ||
        (reason === "lease_expired_scheduled_stop" && alloc.leaseExpiresAt !== observed.leaseExpiresAt))) {
        return sanitizeAllocationForPublic(alloc);
      }
      if (reason === "legacy_release_unverified" && alloc.stage === "releasing" &&
        !alloc.releaseIntent && !alloc.savedRevisionId) {
        alloc.stage = "stopping";
        alloc.desiredState = "stop";
        alloc.recoveryOnly = true;
        this.currentOwner(state, alloc).saveStatus = "recovery_required";
      }
      if (alloc.stage !== "saved" && alloc.stage !== "releasing") {
        const now = this.now();
        const anchor = reason === "heartbeat_lost" ? alloc.lastHeartbeatAt ?? alloc.readyAt
          : reason === "lease_expired_scheduled_stop" ? alloc.leaseExpiresAt
          : alloc.desiredState === "stop" ? alloc.updatedAt : undefined;
        const cutoff = anchor && Number.isFinite(Date.parse(anchor))
          ? new Date(Math.min(Date.parse(anchor), now.getTime())) : now;
        this.markStopping(state, alloc, cutoff.toISOString());
        alloc.updatedAt = now.toISOString();
        alloc.lastError = reason;
      }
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
      this.currentOwner(state, alloc);
      if (alloc.stage === "releasing" || alloc.stage === "saved" ||
        (input.instanceId && alloc.instanceId && alloc.instanceId !== input.instanceId)) {
        throw new AccountError(409, "instance_changed");
      }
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
      // Absence alone must not bypass finalization (or race a newly acquired release intent).
      this.currentOwner(state, alloc);
      if (!input.providerFound || alloc.stage === "releasing" || alloc.stage === "saved") {
        return sanitizeAllocationForPublic(alloc);
      }
      if (input.instanceId && alloc.instanceId && input.instanceId !== alloc.instanceId) {
        throw new AccountError(409, "instance_changed");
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

  /** Authorize a specific instance before DELETE. No caller can waive the save proof. */
  async beginRelease(input: {
    allocationId: string;
    instanceId?: string;
    unusedStartup?: boolean;
  }): Promise<DedicatedV1AllocationRecord> {
    return await this.store.transaction((state) => {
      const alloc = state.dedicatedV1Allocations.get(input.allocationId);
      if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
      const service = this.currentOwner(state, alloc);
      if (alloc.instanceId !== input.instanceId) throw new AccountError(409, "instance_changed");
      const retry = alloc.stage === "releasing";
      const unused = (retry ? alloc.releaseIntent === "unused_startup" : input.unusedStartup) &&
        !alloc.usage.reachedReadiness && !alloc.readyAt && !alloc.pendingUpload &&
        ((alloc.enrollmentConsumed === false && !alloc.agentToken) || alloc.startupFailed === true);
      const saved = (alloc.stage === "saved" || retry) && !!alloc.savedRevisionId &&
        [service.canonical, service.recoverySnapshot].some((s) => s &&
          s.revisionId === alloc.savedRevisionId && s.allocationId === alloc.allocationId &&
          s.generation === alloc.generation);
      if (!unused && !saved) throw new AccountError(409, "refuse_release_before_save");
      alloc.releaseIntent = saved ? "saved" : "unused_startup";
      alloc.stage = "releasing";
      alloc.desiredState = "stop";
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
      this.currentOwner(state, alloc);
      if (alloc.desiredState !== "running" || (alloc.stage !== "creating" && alloc.stage !== "bootstrapping")) {
        throw new AccountError(409, "allocation_not_starting");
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
      if (service.saveStatus === "recovery_required" || service.saveStatus === "saving") {
        throw new AccountError(409, "dedicated_world_recovery_required");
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
    for (const alloc of state.dedicatedV1Allocations.values()) {
      if (alloc.agentToken && safeTokenEqual(alloc.agentToken, token)) return alloc;
    }
    throw new AccountError(401, "unauthorized");
  }

  async markAgentReady(agentToken: string): Promise<{ allocationId: string }> {
    let serviceId: string | undefined;
    const result = await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const nowIso = this.now().toISOString();
      this.currentOwner(state, alloc);
      if (alloc.stage === "stopping" || (alloc.stage === "ready" && alloc.desiredState === "stop")) {
        // Acknowledge so an already running JVM can fetch stop and upload, but never reopen billing.
        this.markStopping(state, alloc, nowIso);
        return { allocationId: alloc.allocationId };
      }
      if (alloc.stage !== "enrolled" && alloc.stage !== "ready") {
        throw new AccountError(409, "allocation_not_starting");
      }
      serviceId = alloc.readyAt ? undefined : alloc.serviceId;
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
    if (serviceId) {
      lodge("ready", { service: serviceId, run: result.allocationId });
    }
    return result;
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
    let positive: { service: string; run: string } | undefined;
    const result = await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const service = this.currentOwner(state, alloc);
      if (alloc.stage === "saved" || alloc.stage === "releasing") {
        throw new AccountError(409, "allocation_already_stopped");
      }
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

      positive = undefined;
      // 3. Track online players & idleSince
      if (
        typeof telemetry?.onlinePlayers === "number" &&
        Number.isSafeInteger(telemetry.onlinePlayers) &&
        telemetry.onlinePlayers >= 0
      ) {
        if (telemetry.onlinePlayers > 0 && !alloc.onlinePlayers) {
          positive = { service: alloc.serviceId, run: alloc.allocationId };
        }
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
        alloc.stopReason = sanitizeConsoleLine(telemetry.stopReason).slice(0, 120);
        if (alloc.stopReason === "process_exited") alloc.recoveryOnly = true;
        this.markStopping(state, alloc, nowIso);
      }

      // 4. Rolling lease renewal, low-balance grace period & pool-first reservation top-up
      const leaseMs = Date.parse(alloc.leaseExpiresAt);
      if (
        (alloc.stage === "ready" || alloc.stage === "enrolled") &&
        alloc.desiredState === "running" &&
        Number.isFinite(leaseMs)
      ) {
        const topUpMinor = checkedMoneyInteger(
          (exactNumerator(
            alloc.offer.hourlyMinor,
            LEASE_RENEWAL_INCREMENT_SECONDS,
          ) + 3599n) / 3600n,
        );
        const balance = balanceOf(state, alloc.accountId);
        const pool = poolBalanceOf(state, alloc.serviceId);
        const auth = state.authorizations.get(alloc.authorizationId);
        const totalAvailable = pool.availableMinor + balance.availableMinor;

        const enqueueSystemCommand = (commandId: string, command: string) => {
          alloc.pendingCommands ??= [];
          if (alloc.pendingCommands.some((c) => c.commandId === commandId)) {
            return;
          }
          if (alloc.pendingCommands.length >= MAX_PENDING_COMMANDS) {
            alloc.pendingCommands.shift();
          }
          alloc.pendingCommands.push({
            commandId,
            command,
            createdAt: nowIso,
          });
        };

        const reserveTopUp = (baseMs: number) => {
          if (!auth) return false;
          const poolTake = Math.min(pool.availableMinor, topUpMinor);
          const walletTake = topUpMinor - poolTake;
          if (poolTake > 0) {
            pool.availableMinor -= poolTake;
            pool.reservedMinor = checkedMoneyInteger(
              BigInt(pool.reservedMinor) + BigInt(poolTake),
            );
            auth.poolReservedMinor = checkedMoneyInteger(
              BigInt(auth.poolReservedMinor ?? 0) + BigInt(poolTake),
            );
            appendPoolLedger(state, {
              ledgerEntryId: this.createId("pledger"),
              serviceId: alloc.serviceId,
              kind: "dedicated_pool_reservation",
              amount: { currency: alloc.offer.currency, amountMinor: poolTake },
              occurredAt: nowIso,
              referenceId: auth.authorizationId,
            });
          }
          if (walletTake > 0) {
            balance.availableMinor -= walletTake;
            balance.reservedMinor = checkedMoneyInteger(
              BigInt(balance.reservedMinor) + BigInt(walletTake),
            );
            auth.walletReservedMinor = checkedMoneyInteger(
              BigInt(auth.walletReservedMinor ?? auth.reservedMinor) +
                BigInt(walletTake),
            );
            appendLedger(state, {
              ledgerEntryId: this.createId("ledger"),
              accountId: alloc.accountId,
              kind: "reservation",
              amount: {
                currency: alloc.offer.currency,
                amountMinor: walletTake,
              },
              occurredAt: nowIso,
              referenceId: auth.authorizationId,
            });
          }
          auth.reservedMinor = checkedMoneyInteger(
            BigInt(auth.reservedMinor) + BigInt(topUpMinor),
          );
          alloc.reservedMinor = checkedMoneyInteger(
            BigInt(alloc.reservedMinor) + BigInt(topUpMinor),
          );
          const nextLeaseIso = new Date(
            Math.max(baseMs, nowMs) + LEASE_RENEWAL_INCREMENT_SECONDS * 1000,
          ).toISOString();
          alloc.leaseExpiresAt = nextLeaseIso;
          auth.expiresAt = nextLeaseIso;
          return true;
        };

        if (alloc.graceExpiresAt) {
          const graceEndMs = Date.parse(alloc.graceExpiresAt);
          if (auth && totalAvailable >= topUpMinor) {
            // Balance topped up or friend chipped in during grace!
            reserveTopUp(nowMs);
            delete alloc.graceStartedAt;
            delete alloc.graceExpiresAt;
            delete alloc.graceWarningsSent;
            enqueueSystemCommand(
              `grace:${alloc.allocationId}:recovered:${nowMs}`,
              "say [XMCL] Balance topped up! Server runtime has been extended.",
            );
          } else if (!Number.isFinite(graceEndMs) || nowMs >= graceEndMs) {
            enqueueSystemCommand(
              `grace:${alloc.allocationId}:expired`,
              "say [XMCL] Grace period ended. Saving world and shutting down server...",
            );
            alloc.desiredState = "stop";
            alloc.lastError = "insufficient_balance_grace_expired";
            alloc.stopReason = "insufficient_balance_grace_expired";
            alloc.stoppedAt ??= nowIso;
            if (alloc.stage === "ready") {
              alloc.stage = "stopping";
            }
          } else {
            const remainingMs = graceEndMs - nowMs;
            alloc.graceWarningsSent ??= [];
            const milestones: Array<{ id: string; thresholdMs: number; label: string }> = [
              { id: "10m", thresholdMs: 10 * 60_000, label: "10 minutes" },
              { id: "5m", thresholdMs: 5 * 60_000, label: "5 minutes" },
              { id: "1m", thresholdMs: 1 * 60_000, label: "1 minute" },
            ];
            for (const m of milestones) {
              if (
                remainingMs <= m.thresholdMs &&
                !alloc.graceWarningsSent.includes(m.id)
              ) {
                alloc.graceWarningsSent.push(m.id);
                enqueueSystemCommand(
                  `grace:${alloc.allocationId}:${m.id}`,
                  `say [XMCL] Low balance warning: ${m.label} left in grace period before automatic save and shutdown.`,
                );
              }
            }
          }
        } else if (leaseMs - nowMs <= LEASE_RENEWAL_THRESHOLD_MS) {
          if (auth && totalAvailable >= topUpMinor) {
            reserveTopUp(leaseMs);
          } else if (auth && this.gracePeriodMs > 0) {
            const capMs = alloc.offer.hourlyMinor > 0
              ? Math.floor(
                (this.graceMaxDebtMinor * 3600_000) / alloc.offer.hourlyMinor,
              )
              : this.gracePeriodMs;
            const effectiveGraceMs = Math.min(this.gracePeriodMs, capMs);
            if (effectiveGraceMs > 0) {
              const graceEndMs = Math.max(leaseMs, nowMs) + effectiveGraceMs;
              const graceEndIso = new Date(graceEndMs).toISOString();
              alloc.graceStartedAt = nowIso;
              alloc.graceExpiresAt = graceEndIso;
              alloc.graceWarningsSent = ["start"];
              // Extend leaseExpiresAt so Go agent watchdog & sweeper do not kill before grace ends
              alloc.leaseExpiresAt = graceEndIso;
              auth.expiresAt = graceEndIso;
              const mins = Math.max(1, Math.round(effectiveGraceMs / 60_000));
              enqueueSystemCommand(
                `grace:${alloc.allocationId}:start`,
                `say [XMCL] Low balance! Entering ${mins}-minute grace period. Top up or use the server chip-in link to keep playing.`,
              );
            } else {
              alloc.desiredState = "stop";
              alloc.lastError = "insufficient_balance_lease_expired";
              alloc.stopReason = "insufficient_balance_lease_expired";
              alloc.stoppedAt ??= nowIso;
              if (alloc.stage === "ready") {
                alloc.stage = "stopping";
              }
            }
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
      }

      if (alloc.desiredState === "stop") this.markStopping(state, alloc, nowIso);
      alloc.updatedAt = nowIso;
      return {
        desiredState: alloc.desiredState,
        leaseExpiresAt: Date.parse(alloc.leaseExpiresAt),
        pendingCommands: structuredClone(alloc.pendingCommands ?? []),
        idleAutoStopMinutes: service?.idleAutoStopMinutes ??
          DEFAULT_IDLE_AUTO_STOP_MINUTES,
      };
    });
    if (positive) lodge("players_positive", positive);
    return result;
  }

  /** Agent reports startup/runtime failure with diagnostic error, console lines, and optional crash artifacts. */
  async reportAgentFailure(
    agentToken: string,
    input: {
      jvmNeverStarted?: boolean;
      error: string;
      consoleLines?: readonly string[];
      diagnostics?: unknown;
    },
  ): Promise<{ allocationId: string; stage: DedicatedV1AllocationStage }> {
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      const nowIso = this.now().toISOString();
      this.currentOwner(state, alloc);
      if (alloc.stage === "saved" || alloc.stage === "releasing") {
        throw new AccountError(409, "allocation_already_stopped");
      }
      alloc.lastError = sanitizeConsoleLine(input.error || "agent_startup_failed");
      if (input.consoleLines && input.consoleLines.length > 0) {
        alloc.consoleTail = appendConsoleTail(
          alloc.consoleTail,
          input.consoleLines,
        );
      }
      this.markStopping(state, alloc, nowIso);
      // Older agents call /failed even after starting Java. Lack of ready is NOT proof of no writes.
      alloc.startupFailed = input.jvmNeverStarted === true && !alloc.usage.reachedReadiness &&
        !alloc.pendingUpload && !alloc.readyAt && !alloc.quarantinedAt && !alloc.recoveryOnly;
      alloc.stopReason = alloc.usage.reachedReadiness ? "runtime_failed" : "startup_failed";
      if (!alloc.startupFailed) alloc.recoveryOnly = true;
      const snapshot = sanitizeDiagnosticsInput(input.diagnostics, {
        allocationId: alloc.allocationId,
        capturedAt: nowIso,
        stage: alloc.stage,
        reason: "startup_failed",
        lastError: alloc.lastError,
        stopReason: alloc.stopReason,
        consoleTail: alloc.consoleTail,
      });
      alloc.diagnostics = snapshot;
      alloc.updatedAt = nowIso;
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (service) {
        service.lastDiagnostics = structuredClone(snapshot);
        service.updatedAt = nowIso;
      }
      return { allocationId: alloc.allocationId, stage: alloc.stage };
    });
  }

  /** Agent reports runtime/exit crash diagnostics (e.g. mid-run process_exited or OOM). */
  async reportAgentDiagnostics(
    agentToken: string,
    input: {
      allocationId?: string;
      reason?: string;
      error?: string;
      consoleLines?: readonly string[];
      diagnostics?: unknown;
    },
  ): Promise<{ allocationId: string; capturedAt: string }> {
    return await this.store.transaction((state) => {
      const alloc = this.findAllocationByAgentToken(state, agentToken);
      if (
        input.allocationId &&
        input.allocationId !== alloc.allocationId
      ) {
        throw new AccountError(403, "agent_allocation_mismatch");
      }
      const nowIso = this.now().toISOString();
      this.currentOwner(state, alloc);
      if (alloc.stage === "saved" || alloc.stage === "releasing") {
        throw new AccountError(409, "allocation_already_stopped");
      }
      if (input.reason === "process_exited") {
        this.markStopping(state, alloc, nowIso);
        alloc.recoveryOnly = true;
        alloc.stopReason = input.reason;
      }
      if (typeof input.error === "string" && input.error.trim().length > 0) {
        alloc.lastError = sanitizeConsoleLine(input.error);
      }
      if (input.consoleLines && input.consoleLines.length > 0) {
        alloc.consoleTail = appendConsoleTail(
          alloc.consoleTail,
          input.consoleLines,
        );
      }
      const snapshot = sanitizeDiagnosticsInput(input.diagnostics, {
        allocationId: alloc.allocationId,
        capturedAt: nowIso,
        stage: alloc.stage,
        reason: input.reason ?? alloc.stopReason,
        lastError: alloc.lastError,
        stopReason: alloc.stopReason ?? input.reason,
        consoleTail: alloc.consoleTail,
      });
      alloc.diagnostics = snapshot;
      alloc.updatedAt = nowIso;
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (service) {
        service.lastDiagnostics = structuredClone(snapshot);
        service.updatedAt = nowIso;
      }
      return {
        allocationId: alloc.allocationId,
        capturedAt: snapshot.capturedAt,
      };
    });
  }

  /** Returns bounded crash/exit diagnostics for a service (active allocation or persisted lastDiagnostics). */
  async getServiceDiagnostics(
    accountId: string,
    serviceId: string,
  ): Promise<{ diagnostics: DedicatedV1DiagnosticsSnapshot }> {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const activeAlloc = service.activeAllocationId
        ? state.dedicatedV1Allocations.get(service.activeAllocationId)
        : undefined;
      if (activeAlloc) {
        const base = activeAlloc.diagnostics;
        const snapshot: DedicatedV1DiagnosticsSnapshot = {
          allocationId: activeAlloc.allocationId,
          capturedAt: base?.capturedAt ?? activeAlloc.updatedAt,
          stage: activeAlloc.stage,
          ...(base?.reason ? { reason: base.reason } : {}),
          ...(activeAlloc.lastError ?? base?.lastError
            ? { lastError: activeAlloc.lastError ?? base?.lastError }
            : {}),
          ...(activeAlloc.stopReason ?? base?.stopReason
            ? { stopReason: activeAlloc.stopReason ?? base?.stopReason }
            : {}),
          ...(base?.exitCode !== undefined ? { exitCode: base.exitCode } : {}),
          ...(base?.signal ? { signal: base.signal } : {}),
          ...(base?.oomKilled ? { oomKilled: true } : {}),
          consoleTail: [...(activeAlloc.consoleTail ?? base?.consoleTail ?? [])],
          ...(base?.latestLogTail !== undefined
            ? { latestLogTail: [...base.latestLogTail] }
            : {}),
          ...(base?.debugLogTail !== undefined
            ? { debugLogTail: [...base.debugLogTail] }
            : {}),
          crashReports: structuredClone(base?.crashReports ?? []),
          ...(base?.hsErrLog
            ? { hsErrLog: structuredClone(base.hsErrLog) }
            : {}),
          ...(base?.mods !== undefined ? { mods: [...base.mods] } : {}),
        };
        return { diagnostics: snapshot };
      }

      if (service.lastDiagnostics) {
        return { diagnostics: structuredClone(service.lastDiagnostics) };
      }

      // Fallback: synthesize from the most recent allocation for this service if any exists.
      let latestAlloc: DedicatedV1AllocationRecord | undefined;
      for (const alloc of state.dedicatedV1Allocations.values()) {
        if (alloc.serviceId !== serviceId) continue;
        if (
          !latestAlloc ||
          alloc.updatedAt > latestAlloc.updatedAt
        ) {
          latestAlloc = alloc;
        }
      }
      if (latestAlloc) {
        return {
          diagnostics: {
            allocationId: latestAlloc.allocationId,
            capturedAt: latestAlloc.diagnostics?.capturedAt ??
              latestAlloc.updatedAt,
            stage: latestAlloc.stage,
            ...(latestAlloc.lastError
              ? { lastError: latestAlloc.lastError }
              : {}),
            ...(latestAlloc.stopReason
              ? { stopReason: latestAlloc.stopReason }
              : {}),
            consoleTail: [...(latestAlloc.consoleTail ?? [])],
            crashReports: structuredClone(
              latestAlloc.diagnostics?.crashReports ?? [],
            ),
          },
        };
      }

      return {
        diagnostics: {
          allocationId: "",
          capturedAt: service.updatedAt,
          stage: "stopped",
          consoleTail: [],
          crashReports: [],
        },
      };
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
  }> {
    return await this.store.transaction((state) => {
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status === "cancelled") {
        return { service: this.hydrateServiceRecord(service) };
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
      service.status = "cancelled";
      service.updatedAt = this.now().toISOString();
      return {
        service: this.hydrateServiceRecord(service),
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

  /** Only an explicit, verified owner choice may unblock a completed rescue. No object is deleted. */
  async selectRecoverySnapshot(input: {
    accountId: string;
    serviceId: string;
    expectedGeneration: number;
    revisionId: string;
    verify: (snapshot: DedicatedV1CanonicalSnapshot) => Promise<boolean>;
  }) {
    const inspect = (state: BillingState) => {
      const s = state.dedicatedV1Services.get(input.serviceId);
      if (!s || s.accountId !== input.accountId) throw new AccountError(404, "dedicated_service_not_found");
      if (s.activeAllocationId || s.generation !== input.expectedGeneration || s.status !== "active") {
        throw new AccountError(409, "recovery_state_changed");
      }
      const selected = [s.canonical, s.recoverySnapshot, s.previousCanonical]
        .find((candidate) => candidate?.revisionId === input.revisionId);
      if (!selected) throw new AccountError(409, "recovery_revision_unknown");
      const replay = s.lastRecoverySelection?.generation === s.generation &&
        s.lastRecoverySelection.revisionId === selected.revisionId && s.canonical?.revisionId === selected.revisionId;
      if (!replay && s.saveStatus !== "recovery_required") throw new AccountError(409, "recovery_state_changed");
      return { s, selected, replay };
    };
    const before = await this.store.read(inspect);
    if (before.replay) return this.hydrateServiceRecord(before.s);
    if (!await input.verify(before.selected)) throw new AccountError(409, "snapshot_blob_verification_failed");
    return await this.store.transaction((state) => {
      const { s, selected, replay } = inspect(state);
      if (replay) return this.hydrateServiceRecord(s);
      if (stableFingerprint(selected) !== stableFingerprint(before.selected) ||
        s.canonical?.revisionId !== before.s.canonical?.revisionId ||
        s.recoverySnapshot?.revisionId !== before.s.recoverySnapshot?.revisionId) {
        throw new AccountError(409, "recovery_state_changed");
      }
      if (s.canonical && selected.revisionId !== s.canonical.revisionId) s.previousCanonical = s.canonical;
      s.canonical = selected;
      delete s.pendingWorldUpload;
      // This is a selected restore point, not evidence of a clean stop in this generation.
      delete s.saveStatus;
      s.updatedAt = this.now().toISOString();
      s.lastRecoverySelection = { generation: s.generation, revisionId: selected.revisionId, selectedAt: s.updatedAt };
      return this.hydrateServiceRecord(s);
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
      if (service.saveStatus === "recovery_required" || service.saveStatus === "saving") {
        throw new AccountError(409, "dedicated_world_recovery_required");
      }
      if (service.canonical) service.previousCanonical = service.canonical;
      delete service.canonical;
      delete service.pendingWorldUpload;
      delete service.saveStatus;
      service.updatedAt = this.now().toISOString();
      return this.hydrateServiceRecord(service);
    });
  }

  /**
   * Validates metadata, quota, stopped state, and hourly rate limit, then registers
   * a pending manual world archive upload on the service record.
   */
  async prepareServiceWorldUpload(input: {
    accountId: string;
    serviceId: string;
    sha256: string;
    sizeBytes: number;
    blobPrefix: string;
    blobRegion?: string;
  }): Promise<{
    uploadId: string;
    blobKey: string;
    blobRegion?: string;
    regionCode: string;
  }> {
    if (
      !/^[a-f0-9]{64}$/i.test(input.sha256) ||
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 1
    ) {
      throw new AccountError(422, "invalid_world_upload_metadata");
    }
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
          throw new AccountError(409, "dedicated_world_upload_requires_stopped");
        }
      }
      const maxStorageBytes = service.offer.maxStorageGiB * 1024 * 1024 * 1024;
      if (service.saveStatus === "recovery_required" || service.saveStatus === "saving") {
        throw new AccountError(409, "dedicated_world_recovery_required");
      }
      if (input.sizeBytes > Math.min(maxStorageBytes, 5000 * 1024 * 1024)) {
        throw new AccountError(422, "world_upload_exceeds_quota");
      }
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      const recent = pruneRecentIsoTimestamps(
        service.recentWorldUploads,
        nowMs,
        WORLD_UPLOAD_WINDOW_MS,
      );
      if (recent.length >= MAX_WORLD_UPLOADS_PER_WINDOW) {
        throw new AccountError(429, "world_upload_rate_limited");
      }
      recent.push(nowIso);
      service.recentWorldUploads = recent;

      const uploadId = this.createId("dwup");
      const blobKey =
        `${input.blobPrefix}/services/${service.serviceId}/world-uploads/${uploadId}.tar.gz`;
      const blobRegion = input.blobRegion?.trim() || undefined;
      service.pendingWorldUpload = {
        uploadId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        sha256: input.sha256.toLowerCase(),
        sizeBytes: input.sizeBytes,
        createdAt: nowIso,
      };
      service.updatedAt = nowIso;
      return {
        uploadId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        regionCode: service.offer.regionCode,
      };
    });
  }

  /**
   * Reads and validates the service's pending world upload prior to blob HEAD verification.
   */
  async getPendingWorldUploadForCommit(input: {
    accountId: string;
    serviceId: string;
    uploadId: string;
  }): Promise<DedicatedV1PendingWorldUpload> {
    return await this.store.read((state) => {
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
          throw new AccountError(409, "dedicated_world_upload_requires_stopped");
        }
      }
      const pending = service.pendingWorldUpload;
      if (!pending || pending.uploadId !== input.uploadId) {
        throw new AccountError(404, "world_upload_not_found");
      }
      return structuredClone(pending);
    });
  }

  /**
   * Atomically promotes a verified pending world upload to the service's canonical snapshot
   * and clears `pendingWorldUpload`.
   */
  async commitServiceWorldUpload(input: {
    accountId: string;
    serviceId: string;
    uploadId: string;
  }): Promise<DedicatedV1ServiceRecord> {
    const result = await this.store.transaction((state) => {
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
          throw new AccountError(409, "dedicated_world_upload_requires_stopped");
        }
      }
      const pending = service.pendingWorldUpload;
      if (!pending || pending.uploadId !== input.uploadId) {
        throw new AccountError(404, "world_upload_not_found");
      }
      const nowIso = this.now().toISOString();
      if (service.saveStatus === "recovery_required" || service.saveStatus === "saving") {
        throw new AccountError(409, "dedicated_world_recovery_required");
      }
      if (service.canonical) service.previousCanonical = service.canonical;
      service.saveStatus = "saved";
      service.canonical = {
        revisionId: this.createId("rev"),
        allocationId: "manual_upload",
        generation: service.generation,
        blobKey: pending.blobKey,
        ...(pending.blobRegion ? { blobRegion: pending.blobRegion } : {}),
        sha256: pending.sha256,
        sizeBytes: pending.sizeBytes,
        committedAt: nowIso,
      };
      delete service.pendingWorldUpload;
      service.updatedAt = nowIso;
      return this.hydrateServiceRecord(service);
    });
    lodge("world_committed", {
      service: input.serviceId,
      revision: result.canonical?.revisionId,
    });
    return result;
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
    reclaimedPastDue: Array<{ serviceId: string; hostname?: string }>;
  }> {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    return await this.store.transaction((state) => {
      let examined = 0;
      const renewed: string[] = [];
      const markedPastDue: string[] = [];
      const reclaimedPastDue: Array<{ serviceId: string; hostname?: string }> = [];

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
        const pool = poolBalanceOf(state, service.serviceId);
        if (
          pool.availableMinor + balance.availableMinor >=
            service.offer.monthlyBaseMinor
        ) {
          const poolTake = Math.min(
            pool.availableMinor,
            service.offer.monthlyBaseMinor,
          );
          const walletTake = service.offer.monthlyBaseMinor - poolTake;
          if (poolTake > 0) pool.availableMinor -= poolTake;
          if (walletTake > 0) balance.availableMinor -= walletTake;
          const nextStart = new Date(periodEndMs);
          const nextEnd = addCalendarMonth(nextStart);
          service.currentPeriodStartedAt = nextStart.toISOString();
          service.currentPeriodEndsAt = nextEnd.toISOString();
          service.status = "active";
          delete service.pastDueSince;
          service.updatedAt = nowIso;

          if (poolTake > 0) {
            appendPoolLedger(state, {
              ledgerEntryId: this.createId("pledger"),
              serviceId: service.serviceId,
              kind: "dedicated_pool_base_fee",
              amount: {
                currency: service.offer.currency,
                amountMinor: poolTake,
              },
              occurredAt: nowIso,
              referenceId: service.serviceId,
            });
          }
          if (walletTake > 0) {
            appendLedger(state, {
              ledgerEntryId: this.createId("ledger"),
              accountId: service.accountId,
              kind: "dedicated_base_fee",
              amount: {
                currency: service.offer.currency,
                amountMinor: walletTake,
              },
              occurredAt: nowIso,
              referenceId: service.serviceId,
            });
          }
          state.idempotencies.set(periodKey, {
            fingerprint: service.currentPeriodEndsAt,
            response: { renewed: true, periodEndsAt: service.currentPeriodEndsAt },
          });
          renewed.push(service.serviceId);
        } else {
          if (service.status !== "past_due") {
            service.status = "past_due";
            service.pastDueSince = nowIso;
            service.updatedAt = nowIso;
          } else if (!service.pastDueSince) {
            service.pastDueSince = service.currentPeriodEndsAt;
          }

          const pastDueAnchorMs = Date.parse(
            service.pastDueSince ?? service.currentPeriodEndsAt,
          );
          const hasNonTerminalAllocation = (() => {
            if (!service.activeAllocationId) return false;
            const current = state.dedicatedV1Allocations.get(
              service.activeAllocationId,
            );
            return Boolean(
              current && current.stage !== "released" &&
                current.stage !== "failed",
            );
          })();

          if (
            this.pastDueReclaimMs > 0 &&
            !hasNonTerminalAllocation &&
            Number.isFinite(pastDueAnchorMs) &&
            nowMs - pastDueAnchorMs >= this.pastDueReclaimMs
          ) {
            const hostname = service.hostname ??
              buildServiceHostname(service.subdomain, this.dnsBaseDomain);
            service.status = "cancelled";
            service.updatedAt = nowIso;
            reclaimedPastDue.push({
              serviceId: service.serviceId,
              ...(hostname ? { hostname } : {}),
            });
          } else {
            markedPastDue.push(service.serviceId);
          }
        }
      }

      return { examined, renewed, markedPastDue, reclaimedPastDue };
    });
  }

  async prepareAgentSnapshot(input: {
    agentToken: string;
    recoveryOnly?: boolean;
    stopReason?: string;
    onResolvedService?: (id: string) => void;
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
    recoveryOnly: boolean;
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
      input.onResolvedService?.(alloc.serviceId);
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (
        !service || service.activeAllocationId !== alloc.allocationId ||
        service.generation !== alloc.generation || alloc.releasedAt ||
        alloc.savedRevisionId || (service.canonical?.generation ?? -1) > alloc.generation ||
        (alloc.stage !== "ready" && alloc.stage !== "stopping") ||
        (alloc.usage.finalized && !(alloc.quarantinedAt && alloc.stage === "stopping"))
      ) throw new AccountError(409, "snapshot_allocation_inactive");
      if (input.sizeBytes > Math.min(5000 * 2 ** 20, alloc.offer.maxStorageGiB * 2 ** 30)) {
        throw new AccountError(422, "storage_quota_exceeded");
      }
      const pending = alloc.pendingUpload;
      if (pending && (pending.sha256 !== input.sha256 || pending.sizeBytes !== input.sizeBytes)) {
        throw new AccountError(409, "snapshot_metadata_mismatch");
      }
      const recoveryOnly = Boolean(input.recoveryOnly || alloc.recoveryOnly ||
        pending?.recoveryOnly || alloc.stopReason === "process_exited" ||
        input.stopReason?.trim() === "process_exited");
      const nowIso = this.now().toISOString();
      const revisionId = pending?.revisionId ?? this.createId(`rev_g${alloc.generation}`);
      const blobKey = pending?.blobKey ??
        `${input.blobPrefix}/worlds/${alloc.serviceId}/${revisionId}.tar.gz`;
      const blobRegion = pending ? pending.blobRegion :
        input.resolveBlobRegion?.(alloc.offer.regionCode)?.trim() || undefined;
      this.markStopping(state, alloc, nowIso);
      alloc.recoveryOnly = recoveryOnly;
      alloc.pendingUpload = {
        revisionId,
        blobKey,
        ...(blobRegion ? { blobRegion } : {}),
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        recoveryOnly,
        createdAt: pending?.createdAt ?? nowIso,
      };
      alloc.updatedAt = nowIso;
      return {
        recoveryOnly,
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
   * then atomically publishes the canonical or recovery snapshot.
   */
  async commitAgentSnapshot(input: {
    agentToken: string;
    recoveryOnly?: boolean;
    stopReason?: string;
    revisionId: string;
    sha256: string;
    sizeBytes: number;
    verifyBlobExact: (target: {
      key: string;
      blobRegion?: string;
      sha256: string;
      sizeBytes: number;
    }) => Promise<boolean>;
  }) {
    const requestedRecovery = input.recoveryOnly === true ||
      input.stopReason?.trim() === "process_exited";
    const receipt = (alloc: DedicatedV1AllocationRecord, revisionId: string) => ({
      allocationId: alloc.allocationId,
      serviceId: alloc.serviceId,
      ...(alloc.recoveryOnly
        ? { recoveryOnly: true as const, recoveryRevisionId: revisionId }
        : { canonicalRevisionId: revisionId }),
    });
    const inspect = (state: BillingState) => {
      const alloc = this.findAllocationByAgentToken(state, input.agentToken);
      const service = state.dedicatedV1Services.get(alloc.serviceId);
      if (alloc.savedRevisionId) {
        const saved = alloc.savedSnapshot ?? (alloc.recoveryOnly
          ? service?.recoverySnapshot : service?.canonical);
        if (!saved || saved.allocationId !== alloc.allocationId ||
          saved.generation !== alloc.generation || saved.revisionId !== input.revisionId ||
          alloc.savedRevisionId !== input.revisionId || saved.sha256 !== input.sha256 ||
          saved.sizeBytes !== input.sizeBytes || (requestedRecovery && !alloc.recoveryOnly)) {
          throw new AccountError(409, "snapshot_metadata_mismatch");
        }
        return { replay: receipt(alloc, saved.revisionId) };
      }
      if (
        !service || service.activeAllocationId !== alloc.allocationId ||
        service.generation !== alloc.generation || alloc.releasedAt ||
        (service.canonical?.generation ?? -1) > alloc.generation ||
        (alloc.stage !== "ready" && alloc.stage !== "stopping") ||
        (alloc.usage.finalized && !(alloc.quarantinedAt && alloc.stage === "stopping"))
      ) throw new AccountError(409, "snapshot_allocation_inactive");
      if (input.sizeBytes > Math.min(5000 * 2 ** 20, alloc.offer.maxStorageGiB * 2 ** 30)) {
        throw new AccountError(422, "storage_quota_exceeded");
      }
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
        alloc, service, allocationId: alloc.allocationId,
        generation: alloc.generation, serviceId: alloc.serviceId,
        recoveryOnly: Boolean(alloc.recoveryOnly || alloc.stopReason === "process_exited"),
        pending: structuredClone(pending),
      };
    };
    const preflight = await this.store.read(inspect);
    if (preflight.replay) return preflight.replay;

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
    const result = await this.store.transaction((state) => {
      const current = inspect(state);
      if (current.replay) return current.replay;
      const { alloc, service, pending } = current;
      if (
        current.allocationId !== preflight.allocationId ||
        current.serviceId !== preflight.serviceId ||
        current.generation !== preflight.generation ||
        pending.blobKey !== preflight.pending.blobKey ||
        pending.blobRegion !== preflight.pending.blobRegion ||
        pending.createdAt !== preflight.pending.createdAt ||
        pending.recoveryOnly !== preflight.pending.recoveryOnly ||
        pending.revisionId !== preflight.pending.revisionId ||
        pending.sha256 !== preflight.pending.sha256 ||
        pending.sizeBytes !== preflight.pending.sizeBytes
      ) {
        throw new AccountError(409, "snapshot_pending_not_found");
      }
      const nowIso = this.now().toISOString();
      alloc.recoveryOnly = requestedRecovery || current.recoveryOnly ||
        preflight.recoveryOnly || Boolean(pending.recoveryOnly);
      const snapshot: DedicatedV1CanonicalSnapshot = {
        revisionId: pending.revisionId,
        allocationId: alloc.allocationId,
        generation: alloc.generation,
        blobKey: pending.blobKey,
        ...(pending.blobRegion ? { blobRegion: pending.blobRegion } : {}),
        sha256: pending.sha256,
        sizeBytes: pending.sizeBytes,
        committedAt: nowIso,
      };
      if (alloc.recoveryOnly) {
        service.recoverySnapshot = snapshot;
        service.saveStatus = "recovery_required";
      } else {
        if (service.canonical) service.previousCanonical = service.canonical;
        service.canonical = snapshot;
        service.saveStatus = "saved";
      }
      service.updatedAt = nowIso;
      alloc.savedSnapshot = structuredClone(snapshot);
      alloc.pendingUpload = undefined;
      alloc.savedRevisionId = pending.revisionId;
      alloc.stage = "saved";
      alloc.stoppedAt ??= nowIso;
      alloc.updatedAt = nowIso;

      return receipt(alloc, pending.revisionId);
    });
    lodge("recoveryOnly" in result ? "snapshot_recovery_saved" : "snapshot_committed", {
      service: result.serviceId,
      run: result.allocationId,
      revision: input.revisionId,
    });
    return result;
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
    /** Quarantine closes only the running charge, NEVER the active world or provider. */
    terminalStage: "released" | "failed" | "quarantine" | "close_usage";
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
      if (input.terminalStage === "quarantine") {
        const owner = this.currentOwner(state, allocation);
        if (allocation.stage !== "stopping" || !allocation.stoppedAt) {
          throw new AccountError(409, "quarantine_state_changed");
        }
        owner.saveStatus = "recovery_required";
        owner.updatedAt = nowIso;
        allocation.quarantinedAt ??= nowIso;
        allocation.lastError ??= "snapshot_recovery_required";
      }
      if (input.terminalStage === "close_usage") {
        this.currentOwner(state, allocation);
        if ((allocation.stage !== "saved" && allocation.stage !== "releasing") ||
          !allocation.stoppedAt || !allocation.savedRevisionId) {
          throw new AccountError(409, "settlement_state_changed");
        }
      }
      if (allocation.usage.finalized) {
        // A verified late save or delayed provider confirmation must not settle twice.
        if (allocation.stage === "releasing" &&
          allocation.releaseIntent === "saved" && input.terminalStage === "released") {
          const owner = this.currentOwner(state, allocation);
          allocation.stage = "released";
          allocation.releasedAt = allocation.updatedAt = nowIso;
          owner.activeAllocationId = undefined;
          owner.updatedAt = nowIso;
        }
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
      const pool = poolBalanceOf(state, allocation.serviceId);
      const poolReserved = auth.poolReservedMinor ?? 0;
      const walletReserved = auth.walletReservedMinor ??
        Math.max(0, auth.reservedMinor - poolReserved);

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

      // Pool-first settlement: consume poolReserved, then walletReserved, then
      // excess from pool.availableMinor, then balance.availableMinor.
      let remainingToCharge = chargeMinor;
      const chargeFromPoolReserved = Math.min(poolReserved, remainingToCharge);
      remainingToCharge -= chargeFromPoolReserved;
      const chargeFromWalletReserved = Math.min(
        walletReserved,
        remainingToCharge,
      );
      remainingToCharge -= chargeFromWalletReserved;
      const extraFromPoolAvailable = Math.min(
        pool.availableMinor,
        remainingToCharge,
      );
      remainingToCharge -= extraFromPoolAvailable;
      const extraFromWalletAvailable = Math.min(
        balance.availableMinor,
        remainingToCharge,
      );
      remainingToCharge -= extraFromWalletAvailable;

      const poolChargeMinor = chargeFromPoolReserved + extraFromPoolAvailable;
      const walletChargeMinor = chargeFromWalletReserved +
        extraFromWalletAvailable;
      const settledChargeMinor = poolChargeMinor + walletChargeMinor;
      const poolUnusedMinor = poolReserved - chargeFromPoolReserved;
      const walletUnusedMinor = walletReserved - chargeFromWalletReserved;
      const unusedMinor = poolUnusedMinor + walletUnusedMinor;

      if (extraFromPoolAvailable > 0) {
        pool.availableMinor -= extraFromPoolAvailable;
      }
      if (extraFromWalletAvailable > 0) {
        balance.availableMinor -= extraFromWalletAvailable;
      }
      if (poolReserved > 0) {
        pool.reservedMinor = checkedMoneyInteger(
          BigInt(pool.reservedMinor) - BigInt(poolReserved),
        );
        pool.availableMinor += poolUnusedMinor;
      }
      if (walletReserved > 0) {
        balance.reservedMinor = checkedMoneyInteger(
          BigInt(balance.reservedMinor) - BigInt(walletReserved),
        );
        balance.availableMinor += walletUnusedMinor;
      }

      if (remainingToCharge > 0) {
        allocation.graceDebtMinor = (allocation.graceDebtMinor ?? 0) +
          remainingToCharge;
        const svc = state.dedicatedV1Services.get(allocation.serviceId);
        if (svc) {
          svc.graceDebtMinor = (svc.graceDebtMinor ?? 0) + remainingToCharge;
        }
      }

      if (poolChargeMinor > 0) {
        appendPoolLedger(state, {
          ledgerEntryId: this.createId("pledger"),
          serviceId: allocation.serviceId,
          kind: "dedicated_pool_runtime_fee",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: poolChargeMinor,
          },
          occurredAt: nowIso,
          referenceId: allocation.allocationId,
        });
      }
      if (walletChargeMinor > 0) {
        appendLedger(state, {
          ledgerEntryId: this.createId("ledger"),
          accountId: allocation.accountId,
          kind: "dedicated_runtime_fee",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: walletChargeMinor,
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

      if (poolUnusedMinor > 0) {
        appendPoolLedger(state, {
          ledgerEntryId: this.createId("pledger"),
          serviceId: allocation.serviceId,
          kind: "dedicated_pool_reservation_release",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: poolUnusedMinor,
          },
          occurredAt: nowIso,
          referenceId: auth.authorizationId,
        });
      }
      if (walletUnusedMinor > 0) {
        appendLedger(state, {
          ledgerEntryId: this.createId("ledger"),
          accountId: allocation.accountId,
          kind: "reservation_release",
          amount: {
            currency: allocation.offer.currency,
            amountMinor: walletUnusedMinor,
          },
          occurredAt: nowIso,
          referenceId: auth.authorizationId,
        });
      }

      auth.reservedMinor = 0;
      auth.poolReservedMinor = 0;
      auth.walletReservedMinor = 0;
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
      allocation.updatedAt = nowIso;
      if (input.terminalStage === "quarantine" || input.terminalStage === "close_usage") {
        return {
          allocation: sanitizeAllocationForPublic(allocation),
          charged: { currency: allocation.offer.currency, amountMinor: settledChargeMinor },
          releasedReservation: { currency: allocation.offer.currency, amountMinor: unusedMinor },
        };
      }
      allocation.stage = input.terminalStage;
      allocation.releasedAt = nowIso;

      const service = state.dedicatedV1Services.get(allocation.serviceId);
      if (service) {
        if (service.activeAllocationId === allocation.allocationId) {
          if (allocation.releaseIntent === "unused_startup" && service.saveStatus === "saving") {
            delete service.saveStatus;
          } else if (reached && allocation.readyAt && !allocation.savedRevisionId) {
            // Legacy in-flight release: never advertise an unverified generation as safe.
            service.saveStatus = "recovery_required";
          }
        }
        if (
          allocation.diagnostics ||
          allocation.lastError ||
          (allocation.consoleTail && allocation.consoleTail.length > 0)
        ) {
          const base = allocation.diagnostics;
          service.lastDiagnostics = {
            allocationId: allocation.allocationId,
            capturedAt: base?.capturedAt ?? nowIso,
            stage: allocation.stage,
            ...(base?.reason ? { reason: base.reason } : {}),
            ...(allocation.lastError ?? base?.lastError
              ? { lastError: allocation.lastError ?? base?.lastError }
              : {}),
            ...(allocation.stopReason ?? base?.stopReason
              ? { stopReason: allocation.stopReason ?? base?.stopReason }
              : {}),
            ...(base?.exitCode !== undefined
              ? { exitCode: base.exitCode }
              : {}),
            ...(base?.signal ? { signal: base.signal } : {}),
            ...(base?.oomKilled ? { oomKilled: true } : {}),
            consoleTail: [...(allocation.consoleTail ?? base?.consoleTail ?? [])],
            ...(base?.latestLogTail !== undefined
              ? { latestLogTail: [...base.latestLogTail] }
              : {}),
            ...(base?.debugLogTail !== undefined
              ? { debugLogTail: [...base.debugLogTail] }
              : {}),
            crashReports: structuredClone(base?.crashReports ?? []),
            ...(base?.hsErrLog
              ? { hsErrLog: structuredClone(base.hsErrLog) }
              : {}),
            ...(base?.mods !== undefined ? { mods: [...base.mods] } : {}),
          };
          service.updatedAt = nowIso;
        }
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

  /**
   * Recovers any `past_due` services and any running allocations currently in
   * low-balance grace period when either the owner's wallet or a server's
   * friend pool receives new funds.
   */
  async recoverGraceOrPastDue(
    accountId: string,
    at: Date = this.now(),
    specificServiceId?: string,
  ): Promise<{ renewedServices: string[]; recoveredAllocations: string[] }> {
    const nowIso = at.toISOString();
    const nowMs = at.getTime();
    return await this.store.transaction((state) => {
      const renewedServices: string[] = [];
      const recoveredAllocations: string[] = [];
      const balance = balanceOf(state, accountId);

      for (const service of state.dedicatedV1Services.values()) {
        if (service.accountId !== accountId || service.status === "cancelled") {
          continue;
        }
        if (specificServiceId && service.serviceId !== specificServiceId) {
          continue;
        }
        const pool = poolBalanceOf(state, service.serviceId);

        // 1. Renew past_due service if pool + wallet >= monthlyBaseMinor
        if (
          service.status === "past_due" &&
          pool.availableMinor + balance.availableMinor >=
            service.offer.monthlyBaseMinor
        ) {
          const poolTake = Math.min(
            pool.availableMinor,
            service.offer.monthlyBaseMinor,
          );
          const walletTake = service.offer.monthlyBaseMinor - poolTake;
          if (poolTake > 0) pool.availableMinor -= poolTake;
          if (walletTake > 0) balance.availableMinor -= walletTake;
          service.currentPeriodStartedAt = nowIso;
          service.currentPeriodEndsAt = addCalendarMonth(at).toISOString();
          service.status = "active";
          delete service.pastDueSince;
          service.updatedAt = nowIso;
          if (poolTake > 0) {
            appendPoolLedger(state, {
              ledgerEntryId: this.createId("pledger"),
              serviceId: service.serviceId,
              kind: "dedicated_pool_base_fee",
              amount: {
                currency: service.offer.currency,
                amountMinor: poolTake,
              },
              occurredAt: nowIso,
              referenceId: service.serviceId,
            });
          }
          if (walletTake > 0) {
            appendLedger(state, {
              ledgerEntryId: this.createId("ledger"),
              accountId: service.accountId,
              kind: "dedicated_base_fee",
              amount: {
                currency: service.offer.currency,
                amountMinor: walletTake,
              },
              occurredAt: nowIso,
              referenceId: service.serviceId,
            });
          }
          renewedServices.push(service.serviceId);
        }

        // 2. Recover any running allocation currently in low-balance grace period
        if (service.activeAllocationId) {
          const alloc = state.dedicatedV1Allocations.get(
            service.activeAllocationId,
          );
          if (
            alloc &&
            alloc.graceExpiresAt &&
            alloc.desiredState === "running" &&
            (alloc.stage === "ready" || alloc.stage === "enrolled")
          ) {
            const topUpMinor = checkedMoneyInteger(
              (exactNumerator(
                alloc.offer.hourlyMinor,
                LEASE_RENEWAL_INCREMENT_SECONDS,
              ) + 3599n) / 3600n,
            );
            const auth = state.authorizations.get(alloc.authorizationId);
            if (auth && pool.availableMinor + balance.availableMinor >= topUpMinor) {
              const poolTake = Math.min(pool.availableMinor, topUpMinor);
              const walletTake = topUpMinor - poolTake;
              if (poolTake > 0) {
                pool.availableMinor -= poolTake;
                pool.reservedMinor = checkedMoneyInteger(
                  BigInt(pool.reservedMinor) + BigInt(poolTake),
                );
                auth.poolReservedMinor = checkedMoneyInteger(
                  BigInt(auth.poolReservedMinor ?? 0) + BigInt(poolTake),
                );
                appendPoolLedger(state, {
                  ledgerEntryId: this.createId("pledger"),
                  serviceId: service.serviceId,
                  kind: "dedicated_pool_reservation",
                  amount: {
                    currency: alloc.offer.currency,
                    amountMinor: poolTake,
                  },
                  occurredAt: nowIso,
                  referenceId: auth.authorizationId,
                });
              }
              if (walletTake > 0) {
                balance.availableMinor -= walletTake;
                balance.reservedMinor = checkedMoneyInteger(
                  BigInt(balance.reservedMinor) + BigInt(walletTake),
                );
                auth.walletReservedMinor = checkedMoneyInteger(
                  BigInt(auth.walletReservedMinor ?? auth.reservedMinor) +
                    BigInt(walletTake),
                );
                appendLedger(state, {
                  ledgerEntryId: this.createId("ledger"),
                  accountId: alloc.accountId,
                  kind: "reservation",
                  amount: {
                    currency: alloc.offer.currency,
                    amountMinor: walletTake,
                  },
                  occurredAt: nowIso,
                  referenceId: auth.authorizationId,
                });
              }
              auth.reservedMinor = checkedMoneyInteger(
                BigInt(auth.reservedMinor) + BigInt(topUpMinor),
              );
              alloc.reservedMinor = checkedMoneyInteger(
                BigInt(alloc.reservedMinor) + BigInt(topUpMinor),
              );
              const nextLeaseIso = new Date(
                nowMs + LEASE_RENEWAL_INCREMENT_SECONDS * 1000,
              ).toISOString();
              alloc.leaseExpiresAt = nextLeaseIso;
              auth.expiresAt = nextLeaseIso;
              delete alloc.graceStartedAt;
              delete alloc.graceExpiresAt;
              delete alloc.graceWarningsSent;
              alloc.pendingCommands ??= [];
              const cmdId = `grace:${alloc.allocationId}:recovered:${nowMs}`;
              if (!alloc.pendingCommands.some((c) => c.commandId === cmdId)) {
                if (alloc.pendingCommands.length >= MAX_PENDING_COMMANDS) {
                  alloc.pendingCommands.shift();
                }
                alloc.pendingCommands.push({
                  commandId: cmdId,
                  command:
                    "say [XMCL] Balance topped up! Server runtime has been extended.",
                  createdAt: nowIso,
                });
              }
              alloc.updatedAt = nowIso;
              recoveredAllocations.push(alloc.allocationId);
            }
          }
        }
      }

      return { renewedServices, recoveredAllocations };
    });
  }

  private generateShareCode(): string {
    const raw = `${this.createId("fnd")}${this.createId("aa")}`
      .replace(/[^A-Za-z0-9]/g, "");
    return raw.slice(0, 28);
  }

  async getFundingLink(accountId: string, serviceId: string): Promise<{
    enabled: boolean;
    shareEnabled: boolean;
    shareCode?: string;
    poolAvailableMinor: number;
    poolReservedMinor: number;
    currency: string;
    estimatedHoursFromPool: number;
    totalContributedMinor: number;
    contributionCount: number;
    recentContributions: Array<{
      ledgerEntryId: string;
      amount: Money;
      occurredAt: string;
      contributorLabel?: string;
    }>;
  }> {
    return await this.store.read((state) => {
      const service = state.dedicatedV1Services.get(serviceId);
      if (!service || service.accountId !== accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const summary = this.buildFundingSummary(state, service);
      const recentContributions = state.dedicatedPoolLedger
        .filter((e) =>
          e.serviceId === serviceId && e.kind === "dedicated_pool_credit"
        )
        .slice(-20)
        .reverse()
        .map((e) => ({
          ledgerEntryId: e.ledgerEntryId,
          amount: e.amount,
          occurredAt: e.occurredAt,
          ...(e.contributorLabel ? { contributorLabel: e.contributorLabel } : {}),
        }));
      return {
        enabled: summary.shareEnabled,
        shareEnabled: summary.shareEnabled,
        ...(summary.shareCode ? { shareCode: summary.shareCode } : {}),
        poolAvailableMinor: summary.poolAvailableMinor,
        poolReservedMinor: summary.poolReservedMinor,
        currency: summary.currency,
        estimatedHoursFromPool: summary.estimatedHoursFromPool,
        totalContributedMinor: summary.totalContributedMinor,
        contributionCount: summary.contributionCount,
        recentContributions,
      };
    });
  }

  async enableFundingLink(input: {
    accountId: string;
    serviceId: string;
    idempotencyKey: string;
    rotate?: boolean;
  }): Promise<{
    enabled: true;
    shareEnabled: true;
    shareCode: string;
    poolAvailableMinor: number;
    poolReservedMinor: number;
    totalContributedMinor: number;
    contributionCount: number;
  }> {
    const idempKey = scopeKey(
      input.accountId,
      `funding_link_enable:${input.serviceId}`,
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({
      serviceId: input.serviceId,
      rotate: Boolean(input.rotate),
    });
    return await this.store.transaction((state) => {
      const replay = state.idempotencies.get(idempKey);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return structuredClone(
          replay.response as {
            enabled: true;
            shareEnabled: true;
            shareCode: string;
            poolAvailableMinor: number;
            poolReservedMinor: number;
            totalContributedMinor: number;
            contributionCount: number;
          },
        );
      }
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      if (service.status === "cancelled") {
        throw new AccountError(409, "dedicated_service_not_active");
      }
      const nowIso = this.now().toISOString();
      let link = state.dedicatedFundingLinks.get(service.serviceId);
      if (!link) {
        const shareCode = this.generateShareCode();
        link = {
          serviceId: service.serviceId,
          accountId: service.accountId,
          shareCode,
          enabled: true,
          totalContributedMinor: 0,
          contributionCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        state.dedicatedFundingLinks.set(service.serviceId, link);
        state.dedicatedFundingLinksByCode.set(shareCode, service.serviceId);
      } else {
        if (input.rotate || !link.enabled) {
          state.dedicatedFundingLinksByCode.delete(link.shareCode);
          if (input.rotate || !link.shareCode) {
            link.shareCode = this.generateShareCode();
          }
          link.enabled = true;
          link.updatedAt = nowIso;
          state.dedicatedFundingLinksByCode.set(
            link.shareCode,
            service.serviceId,
          );
        }
      }
      const pool = poolBalanceOf(state, service.serviceId);
      const result = {
        enabled: true as const,
        shareEnabled: true as const,
        shareCode: link.shareCode,
        poolAvailableMinor: pool.availableMinor,
        poolReservedMinor: pool.reservedMinor,
        totalContributedMinor: link.totalContributedMinor,
        contributionCount: link.contributionCount,
      };
      state.idempotencies.set(idempKey, { fingerprint, response: result });
      return result;
    });
  }

  async disableFundingLink(input: {
    accountId: string;
    serviceId: string;
    idempotencyKey: string;
  }): Promise<{ enabled: false; shareEnabled: false }> {
    const idempKey = scopeKey(
      input.accountId,
      `funding_link_disable:${input.serviceId}`,
      input.idempotencyKey,
    );
    const fingerprint = stableFingerprint({
      serviceId: input.serviceId,
      action: "disable",
    });
    return await this.store.transaction((state) => {
      const replay = state.idempotencies.get(idempKey);
      if (replay) {
        if (replay.fingerprint !== fingerprint) {
          throw new AccountError(409, "idempotency_conflict");
        }
        return replay.response as { enabled: false; shareEnabled: false };
      }
      const service = state.dedicatedV1Services.get(input.serviceId);
      if (!service || service.accountId !== input.accountId) {
        throw new AccountError(404, "dedicated_service_not_found");
      }
      const link = state.dedicatedFundingLinks.get(service.serviceId);
      if (link) {
        state.dedicatedFundingLinksByCode.delete(link.shareCode);
        link.enabled = false;
        link.updatedAt = this.now().toISOString();
      }
      const result = { enabled: false as const, shareEnabled: false as const };
      state.idempotencies.set(idempKey, { fingerprint, response: result });
      return result;
    });
  }

  /**
   * Public (unauthenticated) preview for a Friend AA share link.
   * Strictly sanitized: ZERO owner email, ZERO accountId, ZERO IP/SSH/tokens.
   */
  async getPublicFundingPreview(shareCode: string): Promise<{
    shareCode: string;
    serviceName: string;
    hostname?: string;
    region: string;
    regionLabel: string;
    tier: string;
    tierLabel: string;
    hourlyMinor: number;
    monthlyBaseMinor: number;
    currency: string;
    poolAvailableMinor: number;
    estimatedHoursFromPool: number;
    totalContributedMinor: number;
    contributionCount: number;
    minAmountMinor: number;
    presetAmountsMinor: number[];
  }> {
    return await this.store.read((state) => {
      const serviceId = state.dedicatedFundingLinksByCode.get(shareCode);
      if (!serviceId) {
        throw new AccountError(404, "funding_link_not_found");
      }
      const link = state.dedicatedFundingLinks.get(serviceId);
      const service = state.dedicatedV1Services.get(serviceId);
      if (!link || !link.enabled || !service || service.status === "cancelled") {
        throw new AccountError(404, "funding_link_not_found");
      }
      const hydrated = this.hydrateServiceRecord(service, state);
      const funding = hydrated.funding!;
      const tier = service.offer.tier ?? "camp";
      const tierLabel = tier === "village"
        ? "Together Village"
        : tier === "lodge"
        ? "Together Lodge"
        : "Together Camp";
      return {
        shareCode: link.shareCode,
        serviceName: service.name,
        ...(hydrated.hostname ? { hostname: hydrated.hostname } : {}),
        region: service.offer.regionCode,
        regionLabel: service.offer.regionName ?? service.offer.regionCode,
        tier,
        tierLabel,
        hourlyMinor: service.offer.hourlyMinor,
        monthlyBaseMinor: service.offer.monthlyBaseMinor,
        currency: service.offer.currency,
        poolAvailableMinor: funding.poolAvailableMinor,
        estimatedHoursFromPool: funding.estimatedHoursFromPool,
        totalContributedMinor: funding.totalContributedMinor,
        contributionCount: funding.contributionCount,
        minAmountMinor: 500,
        presetAmountsMinor: [500, 1000, 2000],

      };
    });
  }

  /** Resolves an active shareCode to `{ serviceId, accountId }` for public order creation. */
  async resolveActiveFundingLink(shareCode: string): Promise<{
    serviceId: string;
    accountId: string;
    shareCode: string;
  }> {
    return await this.store.read((state) => {
      const serviceId = state.dedicatedFundingLinksByCode.get(shareCode);
      if (!serviceId) {
        throw new AccountError(404, "funding_link_not_found");
      }
      const link = state.dedicatedFundingLinks.get(serviceId);
      const service = state.dedicatedV1Services.get(serviceId);
      if (!link || !link.enabled || !service || service.status === "cancelled") {
        throw new AccountError(404, "funding_link_not_found");
      }
      return {
        serviceId: service.serviceId,
        accountId: service.accountId,
        shareCode: link.shareCode,
      };
    });
  }
}
