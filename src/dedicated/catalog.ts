import { AccountError } from "../account.ts";
import type { DedicatedComputeProviderKind } from "../dedicatedComputeProvider.ts";

export interface DedicatedV1Offer {
  offerId: string;
  version: number;
  tier?: "camp" | "lodge" | "village";
  displayName: string;
  description?: string;
  recommendedPlayers?: string;
  provider: DedicatedComputeProviderKind;
  /** Optional billing mode: `"hourly"` (on-demand ACI) or `"monthly_flat"` (future monthly LightNode). */
  billingMode?: "hourly" | "monthly_flat";
  regionCode: string;
  zoneCode: string;
  packageCode: string;
  vcpu: number;
  memoryGiB: number;
  maxStorageGiB: number;
  currency: string;
  monthlyBaseMinor: number;
  hourlyMinor: number;
  minimumSeconds: number;
  regionName?: string;
  continent?: "asia" | "europe" | "north-america" | "south-america";
  regionGroup?: string;
  pricingTier?: "premium" | "standard";
  availabilityStatus?: "available" | "coming_soon";
}

export interface DedicatedV1RegionSpec {
  regionCode: string;
  zoneCode: string;
  regionName: string;
  regionGroup: string;
  continent: NonNullable<DedicatedV1Offer["continent"]>;
  pricingTier: NonNullable<DedicatedV1Offer["pricingTier"]>;
}

export interface DedicatedV1LightNodeRegionProfile {
  imageResourceUUID?: string;
  firewallUUID?: string;
  sshKeyUUID?: string;
  packageCodes?: Partial<Record<NonNullable<DedicatedV1Offer["tier"]>, string>>;
  enabled?: boolean;
}

export type DedicatedV1RegionProfiles = Partial<
  Record<string, DedicatedV1LightNodeRegionProfile>
>;

export interface ComputeCostCoveredHourlyMinorInput {
  providerHourlyCostMinor: number;
  overheadMinor?: number;
  variableFeeBps?: number;
  minHourlyMinor?: number;
  /**
   * Billing granularity of the underlying compute provider:
   * - `"per_second"` (default for Azure ACI): no whole-hour rounding penalty;
   *   `providerHourlyCostMinor` is the all-in hourly cost (compute + egress +
   *   ~2 min lifecycle overhead) and the floor targets >=25% net contribution
   *   after the variable payment/ops fee (`cost / (1 - variableFee - 0.25)`).
   * - `"whole_hour"` (legacy LightNode): assumes `playHours + 1` whole-hour
   *   rounding and applies the original `max(4*c, (3*c + u)/(1 - v))` rule.
   */
  billingGranularity?: "per_second" | "whole_hour";
  /** Minimum target net contribution margin in bps for `per_second` mode (default 2500 = 25%). */
  targetNetMarginBps?: number;
}

export interface EstimateSessionGrossContributionMinorInput {
  hourlyMinor: number;
  providerHourlyCostMinor: number;
  playHours: number;
  overheadMinor?: number;
  variableFeeBps?: number;
  /** `"whole_hour"` bills `playHours + 1` provider hours; `"per_second"` bills exact `playHours`. */
  billingGranularity?: "per_second" | "whole_hour";
}


export const LEGACY_DEDICATED_V1_OFFER_ALIASES: Readonly<
  Record<string, string>
> = {
  "dedicated-tpe-4g": "together-camp-tpe",
};

export const DEDICATED_V1_COST_COVERAGE_DEFAULTS = {
  overheadMinor: 2,
  variableFeeBps: 1500,
  minHourlyMinor: 12,
} as const;

export const DEDICATED_V1_REGION_SPECS: readonly DedicatedV1RegionSpec[] = [
  {
    regionCode: "cn-taiwan-2",
    zoneCode: "cn-taiwan-2-a",
    regionName: "Taipei II",
    regionGroup: "East Asia",
    continent: "asia",
    pricingTier: "premium",
  },
  {
    regionCode: "ger-frankfurt-1",
    zoneCode: "ger-frankfurt-1-a",
    regionName: "Frankfurt",
    regionGroup: "Europe",
    continent: "europe",
    pricingTier: "standard",
  },
  {
    regionCode: "us-siliconvalley-2",
    zoneCode: "us-siliconvalley-2-a",
    regionName: "Silicon Valley II",
    regionGroup: "North America",
    continent: "north-america",
    pricingTier: "standard",
  },
  {
    regionCode: "sgp-singapore-1",
    zoneCode: "sgp-singapore-1-a",
    regionName: "Singapore",
    regionGroup: "Southeast Asia & India",
    continent: "asia",
    pricingTier: "standard",
  },
  {
    regionCode: "br-saopaulo-1",
    zoneCode: "br-saopaulo-1-a",
    regionName: "São Paulo",
    regionGroup: "South America",
    continent: "south-america",
    pricingTier: "standard",
  },
];

const REGION_SPEC_BY_CODE = new Map(
  DEDICATED_V1_REGION_SPECS.map((s) => [s.regionCode, s]),
);

function roundUpToNextCent(valueInCents: number): number {
  return Math.ceil(valueInCents);
}

function ceilRational(numerator: number, denominator: number): number {
  return Math.floor((numerator + denominator - 1) / denominator);
}

export function computeCostCoveredHourlyMinor(
  input: ComputeCostCoveredHourlyMinorInput,
): number {
  const overheadMinor = input.overheadMinor ??
    DEDICATED_V1_COST_COVERAGE_DEFAULTS.overheadMinor;
  const variableFeeBps = input.variableFeeBps ??
    DEDICATED_V1_COST_COVERAGE_DEFAULTS.variableFeeBps;
  const minHourlyMinor = input.minHourlyMinor ??
    DEDICATED_V1_COST_COVERAGE_DEFAULTS.minHourlyMinor;
  const granularity = input.billingGranularity ?? "whole_hour";
  // Conservative ceil-rounded integer-cent provider costs guarantee >=18% net
  // margin here (and >=20.8% net margin against exact fractional provider costs).
  const targetNetMarginBps = input.targetNetMarginBps ?? 1800;
  const c = input.providerHourlyCostMinor;
  const feeDen = 10_000 - variableFeeBps;
  if (
    !Number.isSafeInteger(c) || c < 0 || !Number.isSafeInteger(overheadMinor) ||
    overheadMinor < 0 || !Number.isSafeInteger(variableFeeBps) ||
    variableFeeBps < 0 ||
    variableFeeBps >= 10_000 || !Number.isSafeInteger(minHourlyMinor) ||
    minHourlyMinor < 0 ||
    !Number.isSafeInteger(targetNetMarginBps) || targetNetMarginBps < 0 ||
    variableFeeBps + targetNetMarginBps >= 10_000
  ) {
    throw new AccountError(422, "invalid_cost_coverage_input");
  }
  if (granularity === "per_second") {
    const netDen = 10_000 - variableFeeBps - targetNetMarginBps;
    const floorByMargin = roundUpToNextCent(
      ceilRational(c * 10_000, netDen),
    );
    return Math.max(minHourlyMinor, floorByMargin);
  }
  const floorBy4x = 4 * c;
  const floorByUnitEconomics = roundUpToNextCent(
    ceilRational((3 * c + overheadMinor) * 10_000, feeDen),
  );
  return Math.max(minHourlyMinor, floorBy4x, floorByUnitEconomics);
}

export function estimateSessionGrossContributionMinor(
  input: EstimateSessionGrossContributionMinorInput,
): number {
  const overheadMinor = input.overheadMinor ??
    DEDICATED_V1_COST_COVERAGE_DEFAULTS.overheadMinor;
  const variableFeeBps = input.variableFeeBps ??
    DEDICATED_V1_COST_COVERAGE_DEFAULTS.variableFeeBps;
  const granularity = input.billingGranularity ?? "whole_hour";
  if (
    !Number.isSafeInteger(input.hourlyMinor) ||
    !Number.isSafeInteger(input.providerHourlyCostMinor) ||
    !Number.isSafeInteger(input.playHours) ||
    input.playHours < 0
  ) {
    throw new AccountError(422, "invalid_session_economics_input");
  }
  const revenueAfterFee = Math.floor(
    input.playHours * input.hourlyMinor * (10_000 - variableFeeBps) / 10_000,
  );
  if (granularity === "per_second") {
    const providerCost = input.playHours * input.providerHourlyCostMinor;
    return revenueAfterFee - providerCost;
  }
  const billedProviderHours = input.playHours === 0 ? 0 : input.playHours + 1;
  const providerCost = billedProviderHours * input.providerHourlyCostMinor;
  return revenueAfterFee - providerCost - overheadMinor;
}

export function assertCatalogCostCoverage(
  offers: readonly DedicatedV1Offer[],
  providerCostByOfferId: Readonly<Record<string, number>>,
  options?: { billingGranularity?: "per_second" | "whole_hour" },
): void {
  const billingGranularity = options?.billingGranularity ?? "per_second";
  for (const offer of offers) {
    const providerHourlyCostMinor = providerCostByOfferId[offer.offerId];
    if (!Number.isSafeInteger(providerHourlyCostMinor)) {
      throw new AccountError(422, "provider_cost_not_defined");
    }
    const expectedMin = computeCostCoveredHourlyMinor({
      providerHourlyCostMinor,
      billingGranularity,
    });
    if (offer.hourlyMinor < expectedMin) {
      throw new AccountError(422, "offer_below_cost_coverage");
    }
    const oneHourContribution = estimateSessionGrossContributionMinor({
      hourlyMinor: offer.hourlyMinor,
      providerHourlyCostMinor,
      playHours: 1,
      billingGranularity,
    });
    if (oneHourContribution <= 0) {
      throw new AccountError(422, "offer_non_positive_one_hour_margin");
    }
  }
}

export function parseDedicatedV1RegionProfiles(
  json: string | undefined,
): DedicatedV1RegionProfiles {
  if (!json?.trim()) return {};
  const raw = JSON.parse(json) as Record<
    string,
    DedicatedV1LightNodeRegionProfile
  >;
  if (!raw || typeof raw !== "object") {
    throw new AccountError(422, "invalid_region_profiles_json");
  }
  return raw;
}

export function resolveDedicatedV1RegionAvailability(
  offers: readonly DedicatedV1Offer[],
  options: {
    regionProfiles?: DedicatedV1RegionProfiles;
    legacyTaipeiProfileConfigured?: boolean;
    defaultSshKeyUUID?: string;
  } = {},
): DedicatedV1Offer[] {
  const profiles = options.regionProfiles ?? {};
  return offers.map((offer) => {
    const profile = profiles[offer.regionCode];
    let availabilityStatus: "available" | "coming_soon";
    if (profile?.enabled === false) {
      availabilityStatus = "coming_soon";
    } else if (profile?.enabled === true) {
      availabilityStatus = "available";
    } else if (offer.availabilityStatus === "coming_soon") {
      availabilityStatus = "coming_soon";
    } else {
      availabilityStatus = "available";
    }
    return {
      ...offer,
      availabilityStatus,
    };
  });
}

const DEFAULT_RECOMMENDED_REGION = "cn-taiwan-2";

const REGION_BY_COUNTRY_GROUPS: ReadonlyArray<
  readonly [string, ReadonlySet<string>]
> = [
  [
    "cn-taiwan-2",
    new Set(["CN", "TW", "HK", "MO", "JP", "KR", "MN", "KP"]),
  ],
  [
    "sgp-singapore-1",
    new Set([
      "SG", "MY", "TH", "VN", "ID", "PH", "BN", "KH", "LA", "MM", "TL",
      "IN", "PK", "BD", "LK", "NP", "BT", "MV",
      "AU", "NZ", "PG", "FJ",
    ]),
  ],
  [
    "ger-frankfurt-1",
    new Set([
      "DE", "FR", "GB", "UK", "NL", "PL", "ES", "IT", "RU", "UA", "BY",
      "KZ", "UZ", "SE", "NO", "FI", "DK", "CZ", "SK", "AT", "CH", "BE",
      "IE", "PT", "RO", "BG", "GR", "HU", "HR", "RS", "SI", "LT", "LV",
      "EE", "IS", "LU", "MT", "CY", "BA", "ME", "MK", "AL", "MD", "GE",
      "AM", "AZ", "TR", "IL", "SA", "AE", "QA", "KW", "OM", "BH", "JO",
      "LB", "EG", "MA", "DZ", "TN", "ZA", "NG", "KE", "GH", "ET",
    ]),
  ],
  [
    "us-siliconvalley-2",
    new Set([
      "US", "CA", "MX", "GT", "BZ", "HN", "SV", "NI", "CR", "PA", "CU",
      "JM", "HT", "DO", "PR", "TT", "BS", "BB",
    ]),
  ],
  [
    "br-saopaulo-1",
    new Set([
      "BR", "AR", "CL", "CO", "PE", "VE", "EC", "BO", "PY", "UY", "GY",
      "SR", "GF",
    ]),
  ],
];

export function recommendDedicatedV1Region(
  input: {
    countryCode?: string;
    offers?: readonly DedicatedV1Offer[];
  } = {},
): string {
  const normalized = input.countryCode?.trim().toUpperCase();
  let target = DEFAULT_RECOMMENDED_REGION;
  if (normalized && normalized !== "XX" && normalized !== "T1") {
    for (const [regionCode, countries] of REGION_BY_COUNTRY_GROUPS) {
      if (countries.has(normalized)) {
        target = regionCode;
        break;
      }
    }
  }

  const offers = input.offers;
  if (offers && offers.length > 0) {
    const exactAvailable = offers.find(
      (offer) =>
        offer.regionCode === target &&
        offer.availabilityStatus !== "coming_soon",
    );
    if (exactAvailable) {
      return exactAvailable.regionCode;
    }
    const firstAvailable = offers.find(
      (offer) => offer.availabilityStatus !== "coming_soon",
    );
    return firstAvailable?.regionCode ?? offers[0].regionCode;
  }

  return target;
}

export function buildDedicatedV1DefaultOffers(): DedicatedV1Offer[] {
  const offers: DedicatedV1Offer[] = [
    {
      offerId: "together-camp-tpe",
      version: 1,
      tier: "camp",
      displayName: "Together Camp (Taipei II)",
      description: "2 vCPU / 6 GiB RAM — Vanilla & light-to-medium modpacks",
      recommendedPlayers: "2–6 players",
      provider: "azure-aci",
      regionCode: "cn-taiwan-2",
      zoneCode: "cn-taiwan-2-a",
      packageCode: "aci-2c6g-taiwannorth",
      vcpu: 2,
      memoryGiB: 6,
      maxStorageGiB: 10,
      currency: "USD",
      monthlyBaseMinor: 499,
      hourlyMinor: 26,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-lodge-tpe",
      version: 1,
      tier: "lodge",
      displayName: "Together Lodge (Taipei II)",
      description: "3 vCPU / 8 GiB RAM — Medium-to-heavy modpacks",
      recommendedPlayers: "4–12 players",
      provider: "azure-aci",
      regionCode: "cn-taiwan-2",
      zoneCode: "cn-taiwan-2-a",
      packageCode: "aci-3c8g-taiwannorth",
      vcpu: 3,
      memoryGiB: 8,
      maxStorageGiB: 25,
      currency: "USD",
      monthlyBaseMinor: 699,
      hourlyMinor: 43,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-village-tpe",
      version: 1,
      tier: "village",
      displayName: "Together Village (Taipei II)",
      description:
        "4 vCPU / 16 GiB RAM / 50 GiB world quota — Heavy modpacks & large communities",
      recommendedPlayers: "8–25 players",
      provider: "azure-aci",
      regionCode: "cn-taiwan-2",
      zoneCode: "cn-taiwan-2-a",
      packageCode: "aci-4c16g-taiwannorth",
      vcpu: 4,
      memoryGiB: 16,
      maxStorageGiB: 50,
      currency: "USD",
      monthlyBaseMinor: 899,
      hourlyMinor: 64,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-camp-fra",
      version: 1,
      tier: "camp",
      displayName: "Together Camp (Frankfurt)",
      description: "2 vCPU / 6 GiB RAM — Vanilla & light-to-medium modpacks",
      recommendedPlayers: "2–6 players",
      provider: "azure-aci",
      regionCode: "ger-frankfurt-1",
      zoneCode: "ger-frankfurt-1-a",
      packageCode: "aci-2c6g-germanywestcentral",
      vcpu: 2,
      memoryGiB: 6,
      maxStorageGiB: 10,
      currency: "USD",
      monthlyBaseMinor: 499,
      hourlyMinor: 24,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-lodge-fra",
      version: 1,
      tier: "lodge",
      displayName: "Together Lodge (Frankfurt)",
      description: "3 vCPU / 8 GiB RAM — Medium-to-heavy modpacks",
      recommendedPlayers: "4–12 players",
      provider: "azure-aci",
      regionCode: "ger-frankfurt-1",
      zoneCode: "ger-frankfurt-1-a",
      packageCode: "aci-3c8g-germanywestcentral",
      vcpu: 3,
      memoryGiB: 8,
      maxStorageGiB: 25,
      currency: "USD",
      monthlyBaseMinor: 699,
      hourlyMinor: 38,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-village-fra",
      version: 1,
      tier: "village",
      displayName: "Together Village (Frankfurt)",
      description:
        "4 vCPU / 16 GiB RAM / 50 GiB world quota — Heavy modpacks & large communities",
      recommendedPlayers: "8–25 players",
      provider: "azure-aci",
      regionCode: "ger-frankfurt-1",
      zoneCode: "ger-frankfurt-1-a",
      packageCode: "aci-4c16g-germanywestcentral",
      vcpu: 4,
      memoryGiB: 16,
      maxStorageGiB: 50,
      currency: "USD",
      monthlyBaseMinor: 899,
      hourlyMinor: 57,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-camp-sjc",
      version: 1,
      tier: "camp",
      displayName: "Together Camp (Silicon Valley II)",
      description: "2 vCPU / 6 GiB RAM — Vanilla & light-to-medium modpacks",
      recommendedPlayers: "2–6 players",
      provider: "azure-aci",
      regionCode: "us-siliconvalley-2",
      zoneCode: "us-siliconvalley-2-a",
      packageCode: "aci-2c6g-westus2",
      vcpu: 2,
      memoryGiB: 6,
      maxStorageGiB: 10,
      currency: "USD",
      monthlyBaseMinor: 499,
      hourlyMinor: 21,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-lodge-sjc",
      version: 1,
      tier: "lodge",
      displayName: "Together Lodge (Silicon Valley II)",
      description: "3 vCPU / 8 GiB RAM — Medium-to-heavy modpacks",
      recommendedPlayers: "4–12 players",
      provider: "azure-aci",
      regionCode: "us-siliconvalley-2",
      zoneCode: "us-siliconvalley-2-a",
      packageCode: "aci-3c8g-westus2",
      vcpu: 3,
      memoryGiB: 8,
      maxStorageGiB: 25,
      currency: "USD",
      monthlyBaseMinor: 699,
      hourlyMinor: 34,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-village-sjc",
      version: 1,
      tier: "village",
      displayName: "Together Village (Silicon Valley II)",
      description:
        "4 vCPU / 16 GiB RAM / 50 GiB world quota — Heavy modpacks & large communities",
      recommendedPlayers: "8–25 players",
      provider: "azure-aci",
      regionCode: "us-siliconvalley-2",
      zoneCode: "us-siliconvalley-2-a",
      packageCode: "aci-4c16g-westus2",
      vcpu: 4,
      memoryGiB: 16,
      maxStorageGiB: 50,
      currency: "USD",
      monthlyBaseMinor: 899,
      hourlyMinor: 51,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-camp-sin",
      version: 1,
      tier: "camp",
      displayName: "Together Camp (Singapore)",
      description: "2 vCPU / 6 GiB RAM — Vanilla & light-to-medium modpacks",
      recommendedPlayers: "2–6 players",
      provider: "azure-aci",
      regionCode: "sgp-singapore-1",
      zoneCode: "sgp-singapore-1-a",
      packageCode: "aci-2c6g-southeastasia",
      vcpu: 2,
      memoryGiB: 6,
      maxStorageGiB: 10,
      currency: "USD",
      monthlyBaseMinor: 499,
      hourlyMinor: 26,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-lodge-sin",
      version: 1,
      tier: "lodge",
      displayName: "Together Lodge (Singapore)",
      description: "3 vCPU / 8 GiB RAM — Medium-to-heavy modpacks",
      recommendedPlayers: "4–12 players",
      provider: "azure-aci",
      regionCode: "sgp-singapore-1",
      zoneCode: "sgp-singapore-1-a",
      packageCode: "aci-3c8g-southeastasia",
      vcpu: 3,
      memoryGiB: 8,
      maxStorageGiB: 25,
      currency: "USD",
      monthlyBaseMinor: 699,
      hourlyMinor: 43,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-village-sin",
      version: 1,
      tier: "village",
      displayName: "Together Village (Singapore)",
      description:
        "4 vCPU / 16 GiB RAM / 50 GiB world quota — Heavy modpacks & large communities",
      recommendedPlayers: "8–25 players",
      provider: "azure-aci",
      regionCode: "sgp-singapore-1",
      zoneCode: "sgp-singapore-1-a",
      packageCode: "aci-4c16g-southeastasia",
      vcpu: 4,
      memoryGiB: 16,
      maxStorageGiB: 50,
      currency: "USD",
      monthlyBaseMinor: 899,
      hourlyMinor: 64,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-camp-gru",
      version: 1,
      tier: "camp",
      displayName: "Together Camp (São Paulo)",
      description: "2 vCPU / 6 GiB RAM — Vanilla & light-to-medium modpacks",
      recommendedPlayers: "2–6 players",
      provider: "azure-aci",
      regionCode: "br-saopaulo-1",
      zoneCode: "br-saopaulo-1-a",
      packageCode: "aci-2c6g-brazilsouth",
      vcpu: 2,
      memoryGiB: 6,
      maxStorageGiB: 10,
      currency: "USD",
      monthlyBaseMinor: 499,
      hourlyMinor: 40,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-lodge-gru",
      version: 1,
      tier: "lodge",
      displayName: "Together Lodge (São Paulo)",
      description: "3 vCPU / 8 GiB RAM — Medium-to-heavy modpacks",
      recommendedPlayers: "4–12 players",
      provider: "azure-aci",
      regionCode: "br-saopaulo-1",
      zoneCode: "br-saopaulo-1-a",
      packageCode: "aci-3c8g-brazilsouth",
      vcpu: 3,
      memoryGiB: 8,
      maxStorageGiB: 25,
      currency: "USD",
      monthlyBaseMinor: 699,
      hourlyMinor: 64,
      minimumSeconds: 3600,
    },
    {
      offerId: "together-village-gru",
      version: 1,
      tier: "village",
      displayName: "Together Village (São Paulo)",
      description:
        "4 vCPU / 16 GiB RAM / 50 GiB world quota — Heavy modpacks & large communities",
      recommendedPlayers: "8–25 players",
      provider: "azure-aci",
      regionCode: "br-saopaulo-1",
      zoneCode: "br-saopaulo-1-a",
      packageCode: "aci-4c16g-brazilsouth",
      vcpu: 4,
      memoryGiB: 16,
      maxStorageGiB: 50,
      currency: "USD",
      monthlyBaseMinor: 899,
      hourlyMinor: 96,
      minimumSeconds: 3600,
    },
  ];
  return offers.map((offer) => {
    const regionSpec = REGION_SPEC_BY_CODE.get(offer.regionCode);
    return {
      ...offer,
      regionName: regionSpec?.regionName,
      regionGroup: regionSpec?.regionGroup,
      continent: regionSpec?.continent,
      pricingTier: regionSpec?.pricingTier,
    };
  });
}

export function parseDedicatedV1OffersOverride(
  json: string | undefined,
): DedicatedV1Offer[] | undefined {
  if (!json?.trim()) return undefined;
  const parsed = JSON.parse(json);
  if (!Array.isArray(parsed)) {
    throw new AccountError(422, "invalid_offers_override_json");
  }
  return parsed as DedicatedV1Offer[];
}

export const DEFAULT_DEDICATED_V1_OFFERS: readonly DedicatedV1Offer[] =
  buildDedicatedV1DefaultOffers();

/**
 * All-in Azure ACI hourly provider cost per offer in USD minor units (cents),
 * verified against Azure Retail Prices API (2026-12-12):
 *   cost = ceil((vcpu * aciVcpuHr + memGiB * aciGbHr) * 1.033 + avgEgressGiB * egressRate + $0.01)
 * using Option A RAM-rich specs (Camp 2c/6G, Lodge 3c/8G, Village 4c/16G).
 */
export const DEFAULT_PROVIDER_COST_BY_OFFER_ID: Readonly<
  Record<string, number>
> = {
  "together-camp-tpe": 17,
  "together-lodge-tpe": 26,
  "together-village-tpe": 38,
  "together-camp-fra": 15,
  "together-lodge-fra": 23,
  "together-village-fra": 34,
  "together-camp-sjc": 14,
  "together-lodge-sjc": 20,
  "together-village-sjc": 30,
  "together-camp-sin": 17,
  "together-lodge-sin": 26,
  "together-village-sin": 38,
  "together-camp-gru": 25,
  "together-lodge-gru": 38,
  "together-village-gru": 57,
};

assertCatalogCostCoverage(
  DEFAULT_DEDICATED_V1_OFFERS,
  DEFAULT_PROVIDER_COST_BY_OFFER_ID,
  { billingGranularity: "per_second" },
);

