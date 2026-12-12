import { DEFAULT_AZURE_ACI_REGION_MAP } from "./azureAci.ts";
import {
  DedicatedRentalV1Service,
  type DedicatedV1Offer,
  DEFAULT_DEDICATED_V1_OFFERS,
  parseDedicatedV1OffersOverride,
  parseDedicatedV1RegionProfiles,
  resolveDedicatedV1RegionAvailability,
  resolveGraceMaxDebtMinor,
  resolveGracePeriodMs,
} from "./dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import {
  type DedicatedComputeProviderKind,
  type DedicatedV1Database,
} from "./dedicated/types.ts";
import { MongoBillingStore } from "./ledger.ts";
import type { BillingStore } from "./ledger.ts";

/**
 * Parses `MOT_V1_AZURE_REGION_MAP_JSON` merged with `DEFAULT_AZURE_ACI_REGION_MAP`.
 * Shared between HTTP routes, cron worker, and `DedicatedV1Orchestrator`.
 */
export function parseAzureRegionMap(
  rawJson?: string,
): Record<string, string> {
  const merged: Record<string, string> = { ...DEFAULT_AZURE_ACI_REGION_MAP };
  const raw = rawJson?.trim();
  if (!raw) return merged;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) {
          merged[k.trim().toLowerCase()] = v.trim().toLowerCase();
        }
      }
    }
  } catch {
    // Ignore malformed JSON; fall back to defaults
  }
  return merged;
}

/**
 * Resolves the effective compute provider kind from env / offer.
 * Defaults to `"azure-aci"` when `MOT_V1_COMPUTE_PROVIDER` is unset,
 * matching `DEFAULT_DEDICATED_V1_OFFERS`, while honoring explicit `"lightnode"`.
 */
export function resolveDedicatedComputeProviderKind(
  env: Pick<DedicatedV1RuntimeEnv, "MOT_V1_COMPUTE_PROVIDER">,
  offer?: { provider?: DedicatedComputeProviderKind },
  hasInjectedLightNodeOnly = false,
): DedicatedComputeProviderKind {
  const override = env.MOT_V1_COMPUTE_PROVIDER?.trim().toLowerCase();
  if (
    override === "azure-aci" ||
    override === "lightnode" ||
    override === "fly" ||
    override === "hetzner"
  ) {
    return override;
  }
  if (hasInjectedLightNodeOnly) {
    return "lightnode";
  }
  return offer?.provider ?? "azure-aci";
}

/**
 * Resolves the Dedicated Rental v1 offer catalog + per-region availability
 * consistently across HTTP routes and scheduled cron ticks.
 */
export function resolveDedicatedV1Offers(
  env: DedicatedV1RuntimeEnv,
): DedicatedV1Offer[] {
  const overrideOffers = parseDedicatedV1OffersOverride(
    env.MOT_V1_OFFERS_OVERRIDE_JSON,
  );
  const catalogBase = overrideOffers ?? DEFAULT_DEDICATED_V1_OFFERS;
  const kind = resolveDedicatedComputeProviderKind(env);
  if (kind === "azure-aci") {
    const azureRegions = parseAzureRegionMap(env.MOT_V1_AZURE_REGION_MAP_JSON);
    return catalogBase.map((offer) => ({
      ...offer,
      availabilityStatus: (offer.regionCode.toLowerCase() in azureRegions
        ? "available"
        : "coming_soon") as "available" | "coming_soon",
    }));
  }
  return resolveDedicatedV1RegionAvailability(catalogBase, {
    regionProfiles: parseDedicatedV1RegionProfiles(
      env.MOT_V1_LIGHTNODE_REGION_PROFILES_JSON,
    ),
    defaultSshKeyUUID: env.MOT_V1_LIGHTNODE_SSH_KEY_UUID,
    legacyTaipeiProfileConfigured: !!(
      env.MOT_V1_LIGHTNODE_IMAGE_UUID &&
      env.MOT_V1_LIGHTNODE_FIREWALL_UUID &&
      env.MOT_V1_LIGHTNODE_SSH_KEY_UUID
    ),
  });
}

export interface DedicatedRentalRuntimeOptions {
  currency?: string;
  deps?: DedicatedV1RuntimeDeps;
  gracePeriodMs?: number;
  graceMaxDebtMinor?: number;
}

/**
 * Unified factory constructing `DedicatedRentalV1Service` and `DedicatedV1Orchestrator`
 * with identical offer override & availability resolution for both HTTP routes and cron.
 */
export function createDedicatedRentalRuntime(
  storeOrDb: BillingStore | DedicatedV1Database,
  env: DedicatedV1RuntimeEnv & {
    DEDICATED_GRACE_PERIOD_MINUTES?: string;
    DEDICATED_GRACE_MAX_DEBT_MINOR?: string;
  },
  options: DedicatedRentalRuntimeOptions = {},
): {
  service: DedicatedRentalV1Service;
  orchestrator: DedicatedV1Orchestrator;
} {
  const store: BillingStore = "transaction" in storeOrDb
    ? storeOrDb
    : new MongoBillingStore(storeOrDb);
  const offers = resolveDedicatedV1Offers(env);
  const service = new DedicatedRentalV1Service(store, {
    currency: options.currency ?? "USD",
    dnsBaseDomain: env.MOT_V1_DNS_BASE_DOMAIN,
    offers,
    gracePeriodMs: options.gracePeriodMs ??
      resolveGracePeriodMs(env.DEDICATED_GRACE_PERIOD_MINUTES),
    graceMaxDebtMinor: options.graceMaxDebtMinor ??
      resolveGraceMaxDebtMinor(env.DEDICATED_GRACE_MAX_DEBT_MINOR),
  });
  const orchestrator = new DedicatedV1Orchestrator(
    service,
    env,
    options.deps,
  );
  return { service, orchestrator };
}
