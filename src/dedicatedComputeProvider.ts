/**
 * Provider-agnostic multi-cloud compute abstraction for Dedicated Rental v1.
 *
 * Supports both traditional VM providers (`bootstrapMode: "ssh-tofu"`, e.g.
 * LightNode, Hetzner) and container/microVM providers (`bootstrapMode:
 * "container-env"`, e.g. Azure Container Instances, Fly.io) where the
 * `xmcl-dedicated-agent` container is launched directly with
 * `XMCL_AGENT_CONFIG_JSON` injected as a secure environment variable.
 *
 * Pure Web Standards / Deno + Cloudflare Workers compatible (zero Node-only
 * runtime dependencies).
 */

import { AccountError } from "./account.ts";
import type {
  LightNodeInstance,
  LightNodeOpenApiClient,
} from "./lightnode.ts";
import type {
  DedicatedV1LightNodeRegionProfile,
  DedicatedV1RegionProfiles,
} from "./dedicatedRentalV1.ts";

export type DedicatedComputeProviderKind =
  | "lightnode"
  | "azure-aci"
  | "fly"
  | "hetzner";

export type DedicatedComputeBootstrapMode = "ssh-tofu" | "container-env";

export type DedicatedComputeBillingModel =
  | "hourly_on_demand"
  | "monthly_fixed";

export type DedicatedComputeInstanceStatus =
  | "CREATING"
  | "RUNNING"
  | "STOPPED"
  | "DELETING"
  | "FAILED";

export interface DedicatedComputeCreateInput {
  /** DNS-safe lowercase instance name, e.g. `xmcl-d1-g1-xxxx`. */
  instanceName: string;
  /** Logical offer regionCode (e.g. `cn-taiwan-2`, `ger-frankfurt-1`) or native provider region. */
  regionCode: string;
  zoneCode?: string;
  vcpu: number;
  memoryGiB: number;
  mcPort: number;
  packageCode?: string;
  tier?: "camp" | "lodge" | "village";
  /** Required for `container-env` providers; injected via secure env var `XMCL_AGENT_CONFIG_JSON`. */
  agentConfigJson?: string;
  tags?: Record<string, string>;
}

export interface DedicatedComputeCreateReceipt {
  instanceId: string;
  createTaskUUID?: string;
  ip?: string;
  status?: DedicatedComputeInstanceStatus;
}

export interface DedicatedComputeInstance {
  id: string;
  name: string;
  regionCode: string;
  status: DedicatedComputeInstanceStatus;
  pendingStatus?: string;
  address?: string;
  port?: number;
}

export interface DedicatedComputeProvider {
  readonly kind: DedicatedComputeProviderKind;
  readonly billingModel: DedicatedComputeBillingModel;
  readonly bootstrapMode: DedicatedComputeBootstrapMode;
  /** Optional provider-specific error code when `createInstance` fails or is uncertain. */
  readonly createFailureErrorCode?: string;
  /** Optional provider-specific precomputed instance ID for container-env bootstrap. */
  resolvePrecomputedInstanceId?(instanceName: string): string;
  /** Optional provider-specific preflight check before `createInstance` (throws AccountError on misconfiguration). */
  validateRegionConfigured?(input: {
    regionCode: string;
    tier?: "camp" | "lodge" | "village";
  }): void;
  /** Optional provider-owned enumeration of all instances across configured regions for orphan sweeping. */
  listOrphanCandidates?(
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]>;
  createInstance(
    input: DedicatedComputeCreateInput,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeCreateReceipt>;
  getInstance(
    instanceId: string,
    regionCode?: string,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance | undefined>;
  listInstances(
    regionCode: string,
    zoneCode?: string,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]>;
  deleteInstance(
    instanceId: string,
    regionCode?: string,
    signal?: AbortSignal,
  ): Promise<{ asyncTaskUUID?: string }>;
}

export type LightNodeComputeClient = Pick<
  LightNodeOpenApiClient,
  | "submitCreateInstance"
  | "getInstance"
  | "listInstances"
  | "submitReleaseInstance"
>;

export interface LightNodeComputeProviderOptions {
  client: LightNodeComputeClient;
  /** Per-region LightNode profiles keyed by `regionCode`. */
  regionProfiles?: DedicatedV1RegionProfiles;
  /** Optional dynamic profile resolver (overrides `regionProfiles` when provided). */
  resolveProfile?: (
    regionCode: string,
    tier?: "camp" | "lodge" | "village",
  ) => DedicatedV1LightNodeRegionProfile | undefined;
  /** Optional fallback profile (e.g. legacy single-region `cn-taiwan-2` env vars). */
  defaultProfile?: DedicatedV1LightNodeRegionProfile;
  /** Optional default zoneCode map keyed by `regionCode` (used when `input.zoneCode` is omitted). */
  defaultZoneByRegion?: Record<string, string>;
  /** Optional list of configured region/zone pairs for orphan sweeping. */
  configuredRegionZones?: ReadonlyArray<{
    regionCode: string;
    zoneCode: string;
  }>;
}

/**
 * Normalize LightNode `ecsStatus` + `ecsPendingStatus` into the provider-agnostic
 * `DedicatedComputeInstanceStatus` enum.
 */
export function mapLightNodeStatus(
  status: string,
  pendingStatus?: string,
): DedicatedComputeInstanceStatus {
  const s = status.trim().toUpperCase();
  const p = (pendingStatus ?? "").trim().toUpperCase();

  if (
    p.includes("RELEAS") ||
    p.includes("DELET") ||
    s === "DELETING" ||
    s === "RELEASING"
  ) {
    return "DELETING";
  }
  if (s === "FAILED" || s === "ERROR") {
    return "FAILED";
  }
  if (s === "STARTED" || s === "RUNNING") {
    return "RUNNING";
  }
  if (s === "STOPPED" || s === "SHUTOFF" || s === "TERMINATED") {
    return "STOPPED";
  }
  return "CREATING";
}

function toDedicatedComputeInstance(
  inst: LightNodeInstance,
): DedicatedComputeInstance {
  return {
    id: inst.id,
    name: inst.name,
    regionCode: inst.regionCode,
    status: mapLightNodeStatus(inst.status, inst.pendingStatus),
    pendingStatus: inst.pendingStatus || undefined,
    address: inst.address,
  };
}

/**
 * Adapter wrapping `LightNodeOpenApiClient` as a `DedicatedComputeProvider`
 * (`kind = "lightnode"`, `bootstrapMode = "ssh-tofu"`).
 */
export class LightNodeComputeProvider implements DedicatedComputeProvider {
  readonly kind: DedicatedComputeProviderKind = "lightnode";
  readonly billingModel: DedicatedComputeBillingModel = "monthly_fixed";
  readonly bootstrapMode: DedicatedComputeBootstrapMode = "ssh-tofu";
  readonly createFailureErrorCode = "lightnode_create_uncertain_or_failed";

  private readonly client: LightNodeComputeClient;
  private readonly regionProfiles: DedicatedV1RegionProfiles;
  private readonly resolveProfileFn?: LightNodeComputeProviderOptions[
    "resolveProfile"
  ];
  private readonly defaultProfile?: DedicatedV1LightNodeRegionProfile;
  private readonly defaultZoneByRegion: Record<string, string>;
  private readonly configuredRegionZones: ReadonlyArray<{
    regionCode: string;
    zoneCode: string;
  }>;

  constructor(options: LightNodeComputeProviderOptions) {
    this.client = options.client;
    this.regionProfiles = options.regionProfiles ?? {};
    this.resolveProfileFn = options.resolveProfile;
    this.defaultProfile = options.defaultProfile;
    this.defaultZoneByRegion = options.defaultZoneByRegion ?? {};
    this.configuredRegionZones = options.configuredRegionZones ?? [];
  }

  validateRegionConfigured(input: {
    regionCode: string;
    tier?: "camp" | "lodge" | "village";
  }): void {
    const profile = this.resolveRegionProfile(input.regionCode, input.tier);
    if (
      !profile ||
      profile.enabled === false ||
      !profile.imageResourceUUID ||
      !profile.firewallUUID ||
      !profile.sshKeyUUID
    ) {
      throw new AccountError(503, "region_not_configured");
    }
  }

  async listOrphanCandidates(
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]> {
    const zones = this.configuredRegionZones.length > 0
      ? this.configuredRegionZones
      : Object.keys(this.regionProfiles).map((regionCode) => ({
        regionCode,
        zoneCode: this.defaultZoneByRegion[regionCode] ?? `${regionCode}-a`,
      }));
    const results: DedicatedComputeInstance[] = [];
    for (const { regionCode, zoneCode } of zones) {
      const list = await this.listInstances(regionCode, zoneCode, signal);
      results.push(...list);
    }
    return results;
  }

  private resolveRegionProfile(
    regionCode: string,
    tier?: "camp" | "lodge" | "village",
  ): DedicatedV1LightNodeRegionProfile | undefined {
    if (this.resolveProfileFn) {
      return this.resolveProfileFn(regionCode, tier);
    }
    return this.regionProfiles[regionCode] ?? this.defaultProfile;
  }

  async createInstance(
    input: DedicatedComputeCreateInput,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeCreateReceipt> {
    const profile = this.resolveRegionProfile(input.regionCode, input.tier);
    if (!profile || profile.enabled === false) {
      throw new Error(
        `LightNode region profile is not configured or disabled for region: ${input.regionCode}`,
      );
    }

    const imageResourceUUID = profile.imageResourceUUID;
    const firewallUUID = profile.firewallUUID;
    const sshKeyUUID = profile.sshKeyUUID;
    if (!imageResourceUUID || !firewallUUID || !sshKeyUUID) {
      throw new Error(
        `LightNode region profile for ${input.regionCode} is missing imageResourceUUID, firewallUUID, or sshKeyUUID`,
      );
    }

    const packageCode =
      (input.tier ? profile.packageCodes?.[input.tier] : undefined) ??
      input.packageCode;
    if (!packageCode) {
      throw new Error(
        `LightNode packageCode is required for region ${input.regionCode}`,
      );
    }

    const zoneCode = input.zoneCode ??
      this.defaultZoneByRegion[input.regionCode] ??
      `${input.regionCode}-a`;

    const receipt = await this.client.submitCreateInstance(
      {
        packageCode,
        regionCode: input.regionCode,
        zoneCode,
        instanceName: input.instanceName,
        imageResourceUUID,
        firewallUUID,
        sshKeyUUID,
      },
      signal,
    );

    return {
      instanceId: receipt.instanceId,
      createTaskUUID: receipt.asyncTaskUUID,
      status: "CREATING",
    };
  }

  async getInstance(
    instanceId: string,
    _regionCode?: string,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance | undefined> {
    const inst = await this.client.getInstance(instanceId, signal);
    return inst ? toDedicatedComputeInstance(inst) : undefined;
  }

  async listInstances(
    regionCode: string,
    zoneCode?: string,
    _signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]> {
    const resolvedZone = zoneCode ??
      this.defaultZoneByRegion[regionCode] ??
      `${regionCode}-a`;
    const instances = await this.client.listInstances(regionCode, resolvedZone);
    return instances.map(toDedicatedComputeInstance);
  }

  async deleteInstance(
    instanceId: string,
    _regionCode?: string,
    signal?: AbortSignal,
  ): Promise<{ asyncTaskUUID?: string }> {
    const receipt = await this.client.submitReleaseInstance(instanceId, signal);
    return { asyncTaskUUID: receipt.asyncTaskUUID };
  }
}
