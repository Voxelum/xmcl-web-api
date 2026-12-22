import { lodge } from "./lodgeEvents.ts";
import { Buffer } from "node:buffer";
import { AzureAciComputeProvider } from "./azureAci.ts";
import type { DedicatedV1DnsProvider } from "./cloudflareDns.ts";
import {
  type DedicatedComputeProvider,
  type DedicatedComputeProviderKind,
  LightNodeComputeProvider,
} from "./dedicatedComputeProvider.ts";
import {
  parseAzureRegionMap,
  resolveDedicatedComputeProviderKind,
} from "./dedicatedRuntime.ts";
import {
  readDedicatedSecret,
  resolveBlobSigner,
  resolveConfiguredBlobRegion as resolveConfiguredBlobRegionHelper,
  type SecretBindingLike,
  type SecretValue,
} from "./dedicated/blobStore.ts";
import {
  syncDnsDeleteForHostname,
  syncDnsSubdomainTransition,
  syncDnsUpsertForHostname,
} from "./dedicated/dnsSync.ts";
import { LightNodeOpenApiClient } from "./lightnode.ts";
import {
  type DedicatedV1SshBootstrapOptions,
  runDedicatedV1TofuSshBootstrap,
} from "./dedicatedV1Bootstrap.ts";
import {
  type DedicatedV1LoaderKind,
  type DedicatedV1ModpackConfig,
  type DedicatedV1RemoteModInput,
  resolveDedicatedLoader,
  resolveRemoteModList,
} from "./dedicatedV1Modpack.ts";
import {
  DEDICATED_V1_REGION_SPECS,
  DEDICATED_V1_TIER_LIMITS,
  type DedicatedRentalV1Service,
  type DedicatedV1LightNodeRegionProfile,
  parseDedicatedV1RegionProfiles,
} from "./dedicatedRentalV1.ts";
import { AccountError } from "./account.ts";

export {
  readDedicatedSecret,
  type SecretBindingLike,
  type SecretValue,
};

export interface DedicatedV1RuntimeEnv {
  MOT_V1_ENABLED?: string;
  MOT_V1_COMPUTE_PROVIDER?: string;
  MOT_V1_AZURE_SUBSCRIPTION_ID?: string;
  MOT_V1_AZURE_TENANT_ID?: string;
  MOT_V1_AZURE_RESOURCE_GROUP?: string;
  MOT_V1_AZURE_CLIENT_ID?: SecretValue;
  MOT_V1_AZURE_CLIENT_SECRET?: SecretValue;
  MOT_V1_AZURE_ACCESS_TOKEN?: SecretValue;
  MOT_V1_AZURE_CONTAINER_IMAGE?: string;
  MOT_V1_AZURE_ACR_SERVER?: string;
  MOT_V1_AZURE_ACR_USERNAME?: string;
  MOT_V1_AZURE_ACR_PASSWORD?: SecretValue;
  MOT_V1_AZURE_REGION_MAP_JSON?: string;
  LIGHTNODE_API_TOKEN?: SecretValue;
  XMCL_AZURE_BLOB_ENDPOINT?: string;
  XMCL_AZURE_BLOB_CONTAINER?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_NAME?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_KEY?: SecretValue;
  /** Optional JSON map of logical regionCode -> `{ accountName, endpoint, container }` for same-region Blob storage. */
  MOT_V1_AZURE_BLOB_REGIONS_JSON?: string;
  /** Optional JSON secret map of logical regionCode -> Azure Storage Account key. */
  MOT_V1_AZURE_BLOB_REGION_KEYS_JSON?: SecretValue;
  MOT_V1_BLOB_PREFIX?: string;
  MOT_V1_SSH_PRIVATE_KEY?: SecretValue;
  MOT_V1_SSH_PRIVATE_KEY_B64?: SecretValue;
  MOT_V1_LIGHTNODE_IMAGE_UUID?: string;
  MOT_V1_LIGHTNODE_FIREWALL_UUID?: string;
  MOT_V1_LIGHTNODE_SSH_KEY_UUID?: string;
  MOT_V1_LIGHTNODE_REGION_PROFILES_JSON?: string;
  MOT_V1_OFFERS_OVERRIDE_JSON?: string;
  MOT_V1_AGENT_BLOB_KEY?: string;
  MOT_V1_AGENT_SHA256?: string;
  MOT_V1_JRE_BLOB_KEY?: string;
  MOT_V1_JRE_DOWNLOAD_URL?: string;
  MOT_V1_JRE_SHA256?: string;
  MOT_V1_SERVER_JAR_URL?: string;
  MOT_V1_SERVER_JAR_SHA256?: string;
  MOT_V1_CONTROL_PLANE_URL?: string;
  MOT_V1_DNS_BASE_DOMAIN?: string;
  CLOUDFLARE_DNS_API_TOKEN?: SecretValue;
  CLOUDFLARE_DNS_ZONE_ID?: string;
  CURSEFORGE_API_KEY?: SecretValue;
}

export interface DedicatedV1RuntimeDeps {
  computeProvider?: DedicatedComputeProvider;
  lightnode?: Pick<
    LightNodeOpenApiClient,
    | "submitCreateInstance"
    | "getInstance"
    | "listInstances"
    | "submitReleaseInstance"
  >;
  blob?: {
    presign(
      key: string,
      method: "GET" | "PUT",
      expiresInSeconds: number,
    ): Promise<{ url: string; headers?: Record<string, string> }>;
    verifyExact(input: {
      key: string;
      sha256: string;
      sizeBytes: number;
    }): Promise<boolean>;
  };
  /** Optional region-aware Blob signer factory for tests. */
  blobForRegion?: (region?: string) => DedicatedV1RuntimeDeps["blob"];
  sshBootstrap?: (
    opts: DedicatedV1SshBootstrapOptions,
  ) => Promise<{ fingerprint: string; stdout: string }>;
  dns?: DedicatedV1DnsProvider;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export const DEFAULT_MC_1201_JAR_URL =
  "https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar";
export const DEFAULT_MC_1201_JAR_SHA256 =
  "3af73a9dc5a102e38147946360dd27d4d70bae7055bf91cf2151cd5d121b79e0";

export class DedicatedV1Orchestrator {
  private readonly now: () => Date;

  constructor(
    private readonly service: DedicatedRentalV1Service,
    private readonly env: DedicatedV1RuntimeEnv,
    private readonly deps: DedicatedV1RuntimeDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  blobPrefix(): string {
    return (this.env.MOT_V1_BLOB_PREFIX || "mot-v1").replace(/^\/+|\/+$/g, "");
  }

  private async getLightNode() {
    if (this.deps.lightnode) return this.deps.lightnode;
    const token = await readDedicatedSecret(this.env.LIGHTNODE_API_TOKEN);
    if (!token) throw new AccountError(503, "lightnode_not_configured");
    return new LightNodeOpenApiClient({
      token,
      timeoutMs: 25_000,
    });
  }

  private resolveComputeProviderKind(
    offer?: { provider?: DedicatedComputeProviderKind },
  ): DedicatedComputeProviderKind {
    return resolveDedicatedComputeProviderKind(
      this.env,
      offer,
      !!(this.deps.lightnode && !this.deps.computeProvider),
    );
  }

  async hasProvisioningConfigured(): Promise<boolean> {
    if (this.deps.computeProvider || this.deps.lightnode) return true;
    const kind = this.resolveComputeProviderKind();
    if (kind === "azure-aci") {
      const subscriptionId = this.env.MOT_V1_AZURE_SUBSCRIPTION_ID?.trim();
      const resourceGroup = this.env.MOT_V1_AZURE_RESOURCE_GROUP?.trim();
      const containerImage = this.env.MOT_V1_AZURE_CONTAINER_IMAGE?.trim();
      if (!subscriptionId || !resourceGroup || !containerImage) return false;
      const accessToken = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_ACCESS_TOKEN,
      );
      if (accessToken) return true;
      const tenantId = this.env.MOT_V1_AZURE_TENANT_ID?.trim();
      const clientId = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_CLIENT_ID,
      );
      const clientSecret = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_CLIENT_SECRET,
      );
      return !!(tenantId && clientId && clientSecret);
    }
    if (kind === "lightnode") {
      const token = await readDedicatedSecret(this.env.LIGHTNODE_API_TOKEN);
      if (!token) return false;
      if (
        this.env.MOT_V1_LIGHTNODE_IMAGE_UUID &&
        this.env.MOT_V1_LIGHTNODE_FIREWALL_UUID &&
        this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID
      ) {
        return true;
      }
      const profiles = this.resolveRegionProfiles();
      return Object.values(profiles).some((profile) =>
        !!profile &&
        profile.enabled !== false &&
        !!profile.imageResourceUUID &&
        !!profile.firewallUUID &&
        !!(profile.sshKeyUUID || this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID)
      );
    }
    return false;
  }

  async getComputeProvider(
    offer?: { provider?: DedicatedComputeProviderKind },
  ): Promise<DedicatedComputeProvider> {
    if (this.deps.computeProvider) return this.deps.computeProvider;
    const kind = this.resolveComputeProviderKind(offer);
    if (kind === "azure-aci") {
      const subscriptionId = this.env.MOT_V1_AZURE_SUBSCRIPTION_ID?.trim();
      const resourceGroup = this.env.MOT_V1_AZURE_RESOURCE_GROUP?.trim();
      const containerImage = this.env.MOT_V1_AZURE_CONTAINER_IMAGE?.trim();
      if (!subscriptionId || !resourceGroup || !containerImage) {
        throw new AccountError(503, "azure_aci_not_configured");
      }
      const accessToken = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_ACCESS_TOKEN,
      );
      const tenantId = this.env.MOT_V1_AZURE_TENANT_ID?.trim();
      const clientId = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_CLIENT_ID,
      );
      const clientSecret = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_CLIENT_SECRET,
      );
      if (!accessToken && (!tenantId || !clientId || !clientSecret)) {
        throw new AccountError(503, "azure_aci_not_configured");
      }
      const acrServer = this.env.MOT_V1_AZURE_ACR_SERVER?.trim();
      const acrUsername = this.env.MOT_V1_AZURE_ACR_USERNAME?.trim();
      const acrPassword = await readDedicatedSecret(
        this.env.MOT_V1_AZURE_ACR_PASSWORD,
      );
      const registryCredentials = acrServer && acrUsername && acrPassword
        ? {
          server: acrServer,
          username: acrUsername,
          password: acrPassword,
        }
        : undefined;
      return new AzureAciComputeProvider({
        subscriptionId,
        resourceGroup,
        containerImage,
        tenantId,
        clientId,
        clientSecret,
        accessToken,
        registryCredentials,
        regionMap: parseAzureRegionMap(this.env.MOT_V1_AZURE_REGION_MAP_JSON),
        fetch: this.deps.fetchImpl,
        now: () => this.now().getTime(),
      });
    }
    if (kind === "lightnode") {
      const client = await this.getLightNode();
      const profiles = parseDedicatedV1RegionProfiles(
        this.env.MOT_V1_LIGHTNODE_REGION_PROFILES_JSON,
      );
      const hasLegacyTaipei = !!(
        this.env.MOT_V1_LIGHTNODE_IMAGE_UUID &&
        this.env.MOT_V1_LIGHTNODE_FIREWALL_UUID &&
        this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID
      );
      const configuredRegionZones: Array<{
        regionCode: string;
        zoneCode: string;
      }> = [];
      for (const spec of DEDICATED_V1_REGION_SPECS) {
        const profile = profiles[spec.regionCode];
        if (profile?.enabled === false) continue;
        if (
          profile ||
          (spec.regionCode === "cn-taiwan-2" && hasLegacyTaipei)
        ) {
          configuredRegionZones.push({
            regionCode: spec.regionCode,
            zoneCode: spec.zoneCode,
          });
        }
      }
      return new LightNodeComputeProvider({
        client,
        configuredRegionZones,
        resolveProfile: (regionCode, tier) => {
          const profile = this.resolveLightNodeProfile({ regionCode, tier });
          if (!profile) return undefined;
          return {
            ...profile,
            sshKeyUUID: profile.sshKeyUUID ??
              this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID,
          };
        },
      });
    }
    throw new AccountError(503, `compute_provider_not_supported:${kind}`);
  }

  private buildAgentConfigJson(
    alloc: {
      allocationId: string;
      enrollmentToken?: string;
      offer: { memoryGiB: number };
      mcPort: number;
    },
    instanceId: string,
    controlPlaneUrl: string,
  ): string {
    const xmx = computeDedicatedV1JvmXmx(alloc.offer.memoryGiB);
    return JSON.stringify({
      controlPlaneUrl,
      allocationId: alloc.allocationId,
      instanceId,
      enrollmentToken: alloc.enrollmentToken,
      workDir: "/var/lib/xmcl-dedicated",
      javaPath: "java",
      xmx,
      serverPort: alloc.mcPort,
    });
  }

  /**
   * Returns the configured logical storage region key if a dedicated regional
   * Blob account is configured for `regionCode`, otherwise `undefined` (legacy default account).
   */
  resolveConfiguredBlobRegion(regionCode?: string): string | undefined {
    return resolveConfiguredBlobRegionHelper(this.env, regionCode);
  }

  private async getBlobSigner(regionCode?: string) {
    return await resolveBlobSigner(this.env, this.deps, regionCode);
  }

  private async getSshPrivateKey(): Promise<string> {
    const plain = await readDedicatedSecret(this.env.MOT_V1_SSH_PRIVATE_KEY);
    if (plain) return plain;
    const b64 = await readDedicatedSecret(this.env.MOT_V1_SSH_PRIVATE_KEY_B64);
    if (!b64) throw new AccountError(503, "ssh_private_key_not_configured");
    return Buffer.from(b64.trim(), "base64").toString("utf8");
  }

  async syncDnsUpsertForService(serviceId: string, ip: string): Promise<void> {
    if (!ip) return;
    const service = await this.service.getServiceInternal(serviceId);
    await syncDnsUpsertForHostname(this.env, this.deps, service?.hostname, ip);
  }

  async syncDnsDeleteForService(serviceId: string, allocationId?: string): Promise<void> {
    // The renewal worker supplies only a reclaimed service ID, after release.
    if (!allocationId) return;
    try {
      const hostname = await this.service.beginDnsCleanup(serviceId, allocationId);
      if (!hostname) return;
      await syncDnsDeleteForHostname(this.env, this.deps, hostname);
      await this.service.finishDnsCleanup(serviceId);
    } catch {
      // Leave ambiguous names reserved, but don't strand a billable VM or
      // prevent settlement. Provider errors may contain sensitive details.
      console.warn(`[dedicated-v1] DNS cleanup incomplete for ${serviceId}`);
    }
  }

  private resolveRegionProfiles() {
    return parseDedicatedV1RegionProfiles(
      this.env.MOT_V1_LIGHTNODE_REGION_PROFILES_JSON,
    );
  }

  private resolveLightNodeProfile(offer: {
    regionCode: string;
    tier?: "camp" | "lodge" | "village";
  }): DedicatedV1LightNodeRegionProfile | undefined {
    const byRegion = this.resolveRegionProfiles()[offer.regionCode];
    if (byRegion) return byRegion;
    if (offer.regionCode === "cn-taiwan-2") {
      return {
        imageResourceUUID: this.env.MOT_V1_LIGHTNODE_IMAGE_UUID,
        firewallUUID: this.env.MOT_V1_LIGHTNODE_FIREWALL_UUID,
        sshKeyUUID: this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID,
        enabled: true,
      };
    }
    return undefined;
  }

  async syncDnsSubdomainChange(input: {
    previousHostname?: string;
    nextHostname?: string;
    ip?: string;
  }): Promise<void> {
    await syncDnsSubdomainTransition(this.env, this.deps, input);
  }

  /**
   * Submits compute instance creation for an already-persisted `creating` allocation.
   * Safe to call only once per allocation; if `instanceId` is already recorded,
   * returns the existing record without creating a second instance.
   */
  async provisionAllocation(allocationId: string, requestOrigin?: string) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
    if (!alloc.instanceId && (alloc.stage !== "creating" || alloc.desiredState !== "running")) {
      throw new AccountError(409, "allocation_not_starting");
    }
    if (alloc.instanceId) {
      return {
        allocationId: alloc.allocationId,
        instanceId: alloc.instanceId,
        createTaskUUID: alloc.createTaskUUID,
        stage: alloc.stage,
      };
    }

    const provider = await this.getComputeProvider(alloc.offer);

    let agentConfigJson: string | undefined;
    if (provider.bootstrapMode === "container-env") {
      if (!alloc.enrollmentToken) {
        throw new AccountError(409, "enrollment_token_missing");
      }
      const controlPlaneUrl = (
        this.env.MOT_V1_CONTROL_PLANE_URL || requestOrigin || ""
      ).replace(/\/$/, "");
      if (!controlPlaneUrl) {
        throw new AccountError(503, "control_plane_url_not_configured");
      }
      const precomputedInstanceId = provider.resolvePrecomputedInstanceId
        ? provider.resolvePrecomputedInstanceId(alloc.instanceName)
        : alloc.instanceName;
      agentConfigJson = this.buildAgentConfigJson(
        alloc,
        precomputedInstanceId,
        controlPlaneUrl,
      );
    }
    provider.validateRegionConfigured?.({
      regionCode: alloc.offer.regionCode,
      tier: alloc.offer.tier,
    });

    try {
      const receipt = await provider.createInstance({
        instanceName: alloc.instanceName,
        regionCode: alloc.offer.regionCode,
        zoneCode: alloc.offer.zoneCode,
        vcpu: alloc.offer.vcpu,
        memoryGiB: alloc.offer.memoryGiB,
        mcPort: alloc.mcPort,
        packageCode: alloc.offer.packageCode,
        tier: alloc.offer.tier,
        agentConfigJson,
      });
      await this.service.recordCreateReceipt({
        allocationId: alloc.allocationId,
        instanceId: receipt.instanceId,
        createTaskUUID: receipt.createTaskUUID,
      });
      if (receipt.ip) {
        await this.service.recordReconciledProviderState({
          allocationId: alloc.allocationId,
          providerFound: true,
          instanceId: receipt.instanceId,
          status: receipt.status ?? "CREATING",
          ip: receipt.ip,
        });
        await this.syncDnsUpsertForService(alloc.serviceId, receipt.ip);
      }
      return {
        allocationId: alloc.allocationId,
        instanceId: receipt.instanceId,
        createTaskUUID: receipt.createTaskUUID,
        stage: alloc.stage,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.service.recordCreateReceipt({
        allocationId: alloc.allocationId,
        lastError: detail,
      });
      throw new AccountError(
        502,
        provider.createFailureErrorCode ?? "compute_create_uncertain_or_failed",
        detail,
      );
    }
  }

  /**
   * Reconciles live compute provider status/IP into Mongo state.
   * When a releasing allocation is confirmed absent from the provider, automatically
   * finalizes billing settlement (actual seconds + 1h min or $0 if never ready)
   * and refunds any unused reservation.
   */
  async reconcileAllocation(allocationId: string) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");

    const provider = await this.getComputeProvider(alloc.offer);
    let found = alloc.instanceId
      ? await provider.getInstance(alloc.instanceId, alloc.offer.regionCode)
      : undefined;
    if (!found) {
      const instances = await provider.listInstances(
        alloc.offer.regionCode,
        alloc.offer.zoneCode,
      );
      found = instances.find(
        (i) =>
          (alloc.instanceId && i.id === alloc.instanceId) ||
          i.name === alloc.instanceName,
      );
    }

    if (!found) {
      if (alloc.stage === "releasing") {
        await this.syncDnsDeleteForService(alloc.serviceId, alloc.allocationId);
        const actualSeconds = computeActualRuntimeSeconds(
          alloc.readyAt,
          alloc.stoppedAt ?? this.now().toISOString(),
        );
        const finalized = await this.service.finalizeAllocation({
          allocationId: alloc.allocationId,
          reachedReadiness: alloc.usage.reachedReadiness,
          actualSeconds,
          terminalStage: alloc.releaseIntent === "unused_startup" ? "failed" : "released",
        });
        return {
          allocationId: alloc.allocationId,
          providerFound: false,
          stage: finalized.allocation.stage,
          charged: finalized.charged,
          releasedReservation: finalized.releasedReservation,
        };
      }
      const updated = await this.service.recordReconciledProviderState({
        allocationId: alloc.allocationId,
        providerFound: false,
      });
      return {
        allocationId: alloc.allocationId,
        providerFound: false,
        stage: updated.stage,
      };
    }

    const updated = await this.service.recordReconciledProviderState({
      allocationId: alloc.allocationId,
      providerFound: true,
      instanceId: found.id,
      status: found.status,
      ip: found.address,
    });
    if (found.address && updated.desiredState === "running" && updated.stage !== "releasing") {
      await this.syncDnsUpsertForService(alloc.serviceId, found.address);
    }
    return {
      allocationId: alloc.allocationId,
      providerFound: true,
      instanceId: found.id,
      status: found.status,
      pendingStatus: found.pendingStatus,
      ip: found.address ?? null,
      stage: updated.stage,
    };
  }

  /** Runs one-shot controlled TOFU SSH bootstrap (non-root `xmcl-mc` + hardened systemd). */
  async bootstrapAllocation(
    allocationId: string,
    requestOrigin: string,
  ) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");

    const provider = await this.getComputeProvider(alloc.offer);
    if (provider.bootstrapMode === "container-env") {
      return {
        ok: true,
        allocationId: alloc.allocationId,
        ip: alloc.ip,
        skipped: true,
        bootstrapMode: "container-env" as const,
        stdout: "CONTAINER_ENV_BOOTSTRAP_SKIPPED",
      };
    }

    if (!alloc.ip || !alloc.instanceId) {
      throw new AccountError(409, "instance_ip_not_ready");
    }
    if (!alloc.enrollmentToken) {
      throw new AccountError(409, "enrollment_token_missing");
    }
    const agentBlobKey = this.env.MOT_V1_AGENT_BLOB_KEY;
    const agentSha256 = this.env.MOT_V1_AGENT_SHA256;
    if (!agentBlobKey || !agentSha256) {
      throw new AccountError(503, "agent_artifact_not_configured");
    }

    const sshPrivateKey = await this.getSshPrivateKey();
    const signer = await this.getBlobSigner();
    const agentDownload = await signer.presign(agentBlobKey, "GET", 900);
    let jreDownloadUrl = this.env.MOT_V1_JRE_DOWNLOAD_URL;
    if (!jreDownloadUrl && this.env.MOT_V1_JRE_BLOB_KEY) {
      const jreSigned = await signer.presign(
        this.env.MOT_V1_JRE_BLOB_KEY,
        "GET",
        900,
      );
      jreDownloadUrl = jreSigned.url;
    }
    const controlPlaneUrl = (
      this.env.MOT_V1_CONTROL_PLANE_URL || requestOrigin
    ).replace(/\/$/, "");

    const agentConfigJson = this.buildAgentConfigJson(
      alloc,
      alloc.instanceId,
      controlPlaneUrl,
    );

    const runner = this.deps.sshBootstrap ?? runDedicatedV1TofuSshBootstrap;
    const result = await runner({
      host: alloc.ip,
      port: alloc.sshPort,
      privateKey: sshPrivateKey,
      expectedPinnedFingerprint: alloc.sshHostFingerprint,
      onObservedFingerprint: async (fp) => {
        await this.service.pinOrVerifySshHostKey(alloc.allocationId, fp);
      },
      agentDownloadUrl: agentDownload.url,
      agentSha256,
      agentConfigJson,
      jreDownloadUrl,
      jreSha256: this.env.MOT_V1_JRE_SHA256,
    });

    return {
      ok: true,
      allocationId: alloc.allocationId,
      ip: alloc.ip,
      pinnedHostFingerprint: result.fingerprint,
      stdout: result.stdout,
    };
  }

  /** Persist the validated release intent first. A failed DELETE can be retried from releasing. */
  async releaseAllocation(
    allocationId: string,
    options: { unusedStartup?: boolean } = {},
  ) {
    const observed = await this.service.getAllocationInternal(allocationId);
    if (!observed) throw new AccountError(404, "dedicated_allocation_not_found");
    const alloc = await this.service.beginRelease({
      allocationId, instanceId: observed.instanceId, unusedStartup: options.unusedStartup,
    });

    // Reserved DNS cleanup before VM release so LightNode IP recycling cannot hijack the hostname.
    await this.syncDnsDeleteForService(alloc.serviceId, alloc.allocationId);

    const provider = await this.getComputeProvider(alloc.offer);
    let deleteTaskUUID = alloc.deleteTaskUUID;
    const existing = alloc.instanceId
      ? await provider.getInstance(alloc.instanceId, alloc.offer.regionCode)
      : undefined;
    if (alloc.instanceId && existing && existing.status !== "DELETING" && existing.pendingStatus !== "DELETING") {
      const receipt = await provider.deleteInstance(alloc.instanceId, alloc.offer.regionCode);
      deleteTaskUUID = receipt.asyncTaskUUID;
    }

    const remaining = await provider.listInstances(
      alloc.offer.regionCode,
      alloc.offer.zoneCode,
    );
    // A lost create receipt is not evidence of absence. Never delete by name alone.
    const stillThere = remaining.some((i) => i.id === alloc.instanceId || i.name === alloc.instanceName);
    if (stillThere && !alloc.instanceId) throw new AccountError(409, "release_instance_identity_unknown");
    if (!stillThere) {
      const actualSeconds = computeActualRuntimeSeconds(
        alloc.readyAt,
        alloc.stoppedAt ?? this.now().toISOString(),
      );
      const fin = await this.service.finalizeAllocation({
        allocationId: alloc.allocationId,
        reachedReadiness: alloc.usage.reachedReadiness,
        actualSeconds,
        terminalStage: alloc.releaseIntent === "unused_startup" ? "failed" : "released",
      });
      return {
        ok: true,
        allocationId: alloc.allocationId,
        instanceId: alloc.instanceId,
        deleteTaskUUID,
        confirmedAbsent: true,
        stage: fin.allocation.stage,
        charged: fin.charged,
        releasedReservation: fin.releasedReservation,
      };
    }

    return {
      ok: true,
      allocationId: alloc.allocationId,
      instanceId: alloc.instanceId,
      deleteTaskUUID,
      confirmedAbsent: false,
      stage: "releasing",
    };
  }

  /**
   * Best-effort provider IP lookup + Cloudflare DNS A-record sync for an
   * allocation that skipped `reconcileAllocation()` (e.g., `container-env`
   * agents on Azure ACI that self-enroll straight from `creating` to `enrolled`/`ready`).
   * Never throws: agent enrollment and readiness must not fail on transient ARM/DNS blips.
   */
  private async ensureAllocationIpAndDns(allocationId: string): Promise<void> {
    try {
      const alloc = await this.service.getAllocationInternal(allocationId);
      if (!alloc) return;
      if (alloc.ip || alloc.desiredState === "stop") return;
      if (!(await this.hasProvisioningConfigured())) return;
      const provider = await this.getComputeProvider(alloc.offer);
      let found = alloc.instanceId
        ? await provider.getInstance(alloc.instanceId, alloc.offer.regionCode)
        : undefined;
      if (!found) {
        const instances = await provider.listInstances(
          alloc.offer.regionCode,
          alloc.offer.zoneCode,
        );
        found = instances.find(
          (i) =>
            (alloc.instanceId && i.id === alloc.instanceId) ||
            i.name === alloc.instanceName,
        );
      }
      if (!found?.address) return;
      await this.service.recordReconciledProviderState({
        allocationId: alloc.allocationId,
        providerFound: true,
        instanceId: found.id,
        status: found.status,
        ip: found.address,
      });
      await this.syncDnsUpsertForService(alloc.serviceId, found.address);
    } catch (err) {
      console.warn(
        `[dedicated-v1] best-effort IP/DNS sync failed for ${allocationId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /** Outbound Agent enroll: returns agentToken, server.jar info, optional modpack spec, and optional restore SAS URL. */
  async enrollAgent(input: {
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
  }) {
    const enrolled = await this.service.enrollAgent(input);
    try {
      return await this.buildEnrollmentResponse(input.allocationId, enrolled);
    } catch (error) {
      // One-shot enrollment was consumed but no client has received the launch payload.
      await this.service.reportAgentFailure(enrolled.agentToken, {
        error: "enrollment_payload_failed", jvmNeverStarted: true,
      });
      throw error;
    }
  }

  private async buildEnrollmentResponse(
    allocationId: string,
    enrolled: Awaited<ReturnType<DedicatedRentalV1Service["enrollAgent"]>>,
  ) {
    await this.ensureAllocationIpAndDns(allocationId);
    let restoreUrl = "";
    let restoreSha256 = "";
    if (enrolled.canonical) {
      const canonicalSigner = await this.getBlobSigner(
        enrolled.canonical.blobRegion,
      );
      const signed = await canonicalSigner.presign(
        enrolled.canonical.blobKey,
        "GET",
        900,
      );
      restoreUrl = signed.url;
      restoreSha256 = enrolled.canonical.sha256;
    }

    let modpackPayload:
      | {
        minecraftVersion: string;
        loader: DedicatedV1ModpackConfig["loader"];
        bundleUrl?: string;
        bundleSha256?: string;
        remoteMods: Array<{
          path: string;
          url: string;
          sha256?: string;
          sha512?: string;
          sha1?: string;
          sizeBytes?: number;
        }>;
        onlineMode?: boolean;
        motd?: string;
        maxPlayers?: number;
        viewDistance?: number;
      }
      | undefined;
    if (enrolled.modpack) {
      let bundleUrl: string | undefined;
      if (enrolled.modpack.bundleBlobKey) {
        const bundleSigner = await this.getBlobSigner(
          enrolled.modpack.bundleBlobRegion,
        );
        const signed = await bundleSigner.presign(
          enrolled.modpack.bundleBlobKey,
          "GET",
          900,
        );
        bundleUrl = signed.url;
      }
      modpackPayload = {
        minecraftVersion: enrolled.modpack.minecraftVersion,
        loader: enrolled.modpack.loader,
        ...(bundleUrl ? { bundleUrl } : {}),
        ...(enrolled.modpack.bundleSha256
          ? { bundleSha256: enrolled.modpack.bundleSha256 }
          : {}),
        remoteMods: enrolled.modpack.remoteMods.map((m) => ({
          path: m.path,
          url: m.url,
          ...(m.sha256 ? { sha256: m.sha256 } : {}),
          ...(m.sha512 ? { sha512: m.sha512 } : {}),
          ...(m.sha1 ? { sha1: m.sha1 } : {}),
          ...(m.sizeBytes ? { sizeBytes: m.sizeBytes } : {}),
        })),
        ...(enrolled.modpack.onlineMode !== undefined
          ? { onlineMode: enrolled.modpack.onlineMode }
          : {}),
        ...(enrolled.modpack.motd ? { motd: enrolled.modpack.motd } : {}),
        ...(enrolled.modpack.maxPlayers
          ? { maxPlayers: enrolled.modpack.maxPlayers }
          : {}),
        ...(enrolled.modpack.viewDistance
          ? { viewDistance: enrolled.modpack.viewDistance }
          : {}),
      };
    }

      return {
        agentToken: enrolled.agentToken,
        serverJarUrl: this.env.MOT_V1_SERVER_JAR_URL || DEFAULT_MC_1201_JAR_URL,
        serverJarSha256: this.env.MOT_V1_SERVER_JAR_SHA256 ||
          DEFAULT_MC_1201_JAR_SHA256,
        restoreUrl,
        restoreSha256,
        ...(modpackPayload ? { modpack: modpackPayload } : {}),
        ...(enrolled.serverSettings
          ? { serverSettings: enrolled.serverSettings }
          : {}),
        idleAutoStopMinutes: enrolled.idleAutoStopMinutes,
        leaseExpiresAt: enrolled.leaseExpiresAtMs,
      };
    }

  /** Outbound Agent ready: marks allocation ready and backfills IP + DNS if missed during startup. */
  async markAgentReady(agentToken: string): Promise<{ allocationId: string }> {
    const res = await this.service.markAgentReady(agentToken);
    await this.ensureAllocationIpAndDns(res.allocationId);
    return res;
  }

  async selectRecoverySnapshot(input: {
    accountId: string; serviceId: string; expectedGeneration: number; revisionId: string;
  }) {
    return await this.service.selectRecoverySnapshot({
      ...input,
      verify: async (s) => (await this.getBlobSigner(s.blobRegion)).verifyExact({
        key: s.blobKey, sha256: s.sha256, sizeBytes: s.sizeBytes,
      }),
    });
  }

  /** Default remains canonical. An owner can inspect a rescue without promoting it. */
  async getWorldDownloadUrl(input: {
    accountId: string;
    serviceId: string;
    source?: "canonical" | "recovery" | "previous";
    expiresInSeconds?: number;
  }) {
    const { service } = await this.service.getService(input.accountId, input.serviceId);
    const snapshot = input.source === "recovery" ? service.recoverySnapshot
      : input.source === "previous" ? service.previousCanonical : service.canonical;
    if (!snapshot) throw new AccountError(404, "dedicated_world_snapshot_not_found");
    const ttl = input.expiresInSeconds ?? 900;
    const signer = await this.getBlobSigner(snapshot.blobRegion);
    const signed = await signer.presign(snapshot.blobKey, "GET", ttl);
    await this.service.recordWorldDownload(input.accountId, input.serviceId);
    return {
      url: signed.url,
      source: input.source ?? "canonical",
      revisionId: snapshot.revisionId,
      sizeBytes: snapshot.sizeBytes,
      sha256: snapshot.sha256,
      committedAt: snapshot.committedAt,
      expiresAt: new Date(this.now().getTime() + ttl * 1000).toISOString(),
    };
  }

  /** Issues a scoped Azure Blob PUT SAS URL for uploading a manual `.tar.gz` world archive. */
  async prepareWorldUpload(input: {
    accountId: string;
    serviceId: string;
    sha256: string;
    sizeBytes: number;
    expiresInSeconds?: number;
  }) {
    let serviceId: string | undefined;
    let stage: PrepareStage = "lookup";
    try {
      const { service } = await this.service.getService(
        input.accountId,
        input.serviceId,
      );
      serviceId = service.serviceId;
      const blobRegion = this.resolveConfiguredBlobRegion(
        service.offer.regionCode,
      );
      stage = "transaction";
      const prepared = await this.service.prepareServiceWorldUpload({
        accountId: input.accountId,
        serviceId: input.serviceId,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        blobPrefix: this.blobPrefix(),
        ...(blobRegion ? { blobRegion } : {}),
      });
      const ttl = input.expiresInSeconds ?? 900;
      stage = prepared.blobRegion ? "regional_signer" : "default_signer";
      const signer = await this.getBlobSigner(prepared.blobRegion);
      stage = "presign";
      const signed = await signer.presign(prepared.blobKey, "PUT", ttl);
      const expiresAt = new Date(this.now().getTime() + ttl * 1000)
        .toISOString();
      return {
        uploadId: prepared.uploadId,
        uploadUrl: signed.url,
        headers: {
          "x-ms-blob-type": "BlockBlob",
          ...(signed.headers ?? {}),
        },
        expiresAt,
      };
    } catch (error) {
      lodge("world_prepare_failed", {
        service: serviceId,
        reason: prepareReason(error, "world", stage),
      });
      throw error;
    }
  }

  /**
   * Verify the complete archive length and SHA-256 before promoting the manual upload.
   */
  async commitWorldUpload(input: {
    accountId: string;
    serviceId: string;
    uploadId: string;
  }) {
    const pending = await this.service.getPendingWorldUploadForCommit({
      accountId: input.accountId,
      serviceId: input.serviceId,
      uploadId: input.uploadId,
    });
    const signer = await this.getBlobSigner(pending.blobRegion);
    const verified = await signer.verifyExact({
      key: pending.blobKey,
      sha256: pending.sha256,
      sizeBytes: pending.sizeBytes,
    });
    if (!verified) {
      throw new AccountError(422, "world_upload_missing_or_size_mismatch");
    }
    return await this.service.commitServiceWorldUpload({
      accountId: input.accountId,
      serviceId: input.serviceId,
      uploadId: input.uploadId,
    });
  }

  /**
   * Releases a broken bootstrapping VM and provisions a replacement VM (max 1 retry per allocation).
   */
  async replaceBrokenBootstrappingVm(input: {
    allocationId: string;
    reason: string;
  }) {
    const alloc = await this.service.getAllocationInternal(input.allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
    const oldInstanceId = alloc.instanceId;
    const prepared = await this.service.prepareVmReplacement({
      allocationId: input.allocationId,
      reason: input.reason,
    });
    if (!prepared.replaced) {
      return { replaced: false as const, allocation: prepared.allocation };
    }
    await this.syncDnsDeleteForService(alloc.serviceId, alloc.allocationId);
    if (oldInstanceId) {
      try {
        const provider = await this.getComputeProvider(alloc.offer);
        await provider.deleteInstance(oldInstanceId, alloc.offer.regionCode);
      } catch (err) {
        console.warn(
          `[dedicated-v1] best-effort release of broken VM ${oldInstanceId} failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const receipt = await this.provisionAllocation(input.allocationId);
    return {
      replaced: true as const,
      oldInstanceId,
      newInstanceId: receipt.instanceId,
      allocation: prepared.allocation,
    };
  }

  /** Issues a scoped Azure Blob PUT SAS URL for uploading a lean `.xmcl-server-bundle` ZIP. */
  async prepareLeanBundleUpload(input: {
    accountId: string;
    serviceId: string;
    sha256: string;
    sizeBytes: number;
  }) {
    let serviceId: string | undefined;
    let stage: PrepareStage = "lookup";
    try {
      const { service } = await this.service.getService(
        input.accountId,
        input.serviceId,
      );
      serviceId = service.serviceId;
      const blobRegion = this.resolveConfiguredBlobRegion(
        service.offer.regionCode,
      );
      stage = "transaction";
      const prepared = await this.service.prepareServiceBundleUpload({
        ...input,
        blobPrefix: this.blobPrefix(),
        ...(blobRegion ? { blobRegion } : {}),
      });
      stage = prepared.blobRegion ? "regional_signer" : "default_signer";
      const signer = await this.getBlobSigner(prepared.blobRegion);
      stage = "presign";
      const signed = await signer.presign(prepared.blobKey, "PUT", 900);
      return {
        bundleId: prepared.bundleId,
        uploadUrl: signed.url,
        headers: signed.headers ?? {},
      };
    } catch (error) {
      lodge("bundle_prepare_failed", { service: serviceId, reason: prepareReason(error, "bundle", stage) });
      throw error;
    }
  }

  /**
   * Configures a Dedicated Rental v1 service's Minecraft runtime (Vanilla/Fabric/Forge/NeoForge),
   * resolves official remote mod IDs server-side (Modrinth/CurseForge), and optionally binds a
   * SHA-256 verified lean bundle uploaded via `prepareLeanBundleUpload`.
   */
  async configureServiceModpack(input: {
    accountId: string;
    serviceId: string;
    minecraftVersion: string;
    loaderKind: DedicatedV1LoaderKind;
    loaderVersion?: string;
    remoteMods?: readonly DedicatedV1RemoteModInput[];
    bundleId?: string;
    onlineMode?: boolean;
    motd?: string;
    maxPlayers?: number;
    viewDistance?: number;
  }) {
    const curseforgeApiKey = await readDedicatedSecret(
      this.env.CURSEFORGE_API_KEY,
    );
    const resolveDeps = {
      fetchImpl: this.deps.fetchImpl,
      curseforgeApiKey,
    };
    const loader = await resolveDedicatedLoader(
      {
        minecraftVersion: input.minecraftVersion,
        loaderKind: input.loaderKind,
        loaderVersion: input.loaderVersion,
      },
      resolveDeps,
    );
    const remoteMods = await resolveRemoteModList(
      input.remoteMods ?? [],
      resolveDeps,
    );

    let bundleBlobKey: string | undefined;
    let bundleBlobRegion: string | undefined;
    let bundleSha256: string | undefined;
    let bundleSizeBytes: number | undefined;
    if (input.bundleId) {
      const pending = await this.service.getPendingBundleUpload(
        input.accountId,
        input.serviceId,
      );
      if (!pending || pending.bundleId !== input.bundleId) {
        throw new AccountError(409, "bundle_upload_not_found");
      }
      const signer = await this.getBlobSigner(pending.blobRegion);
      const verified = await signer.verifyExact({
        key: pending.blobKey,
        sha256: pending.sha256,
        sizeBytes: pending.sizeBytes,
      });
      if (!verified) {
        throw new AccountError(409, "bundle_blob_verification_failed");
      }
      bundleBlobKey = pending.blobKey;
      bundleBlobRegion = pending.blobRegion;
      bundleSha256 = pending.sha256;
      bundleSizeBytes = pending.sizeBytes;
    }

    const { service: svc } = await this.service.getService(
      input.accountId,
      input.serviceId,
    );
    const tierKey = svc.offer.tier ??
      (svc.offer.memoryGiB >= 16
        ? "village"
        : svc.offer.memoryGiB >= 8
        ? "lodge"
        : "camp");
    const tierLimits = DEDICATED_V1_TIER_LIMITS[tierKey];

    const modpack: DedicatedV1ModpackConfig = {
      minecraftVersion: input.minecraftVersion.trim(),
      loader,
      ...(bundleBlobKey
        ? {
          bundleBlobKey,
          ...(bundleBlobRegion ? { bundleBlobRegion } : {}),
          bundleSha256,
          bundleSizeBytes,
        }
        : {}),
      remoteMods,
      ...(typeof input.onlineMode === "boolean"
        ? { onlineMode: input.onlineMode }
        : {}),
      ...(typeof input.motd === "string" && input.motd.trim()
        ? { motd: input.motd.trim().slice(0, 120) }
        : {}),
      ...(typeof input.maxPlayers === "number" &&
          Number.isSafeInteger(input.maxPlayers) &&
          input.maxPlayers >= 1
        ? { maxPlayers: Math.min(input.maxPlayers, tierLimits.maxPlayers) }
        : {}),
      ...(typeof input.viewDistance === "number" &&
          Number.isSafeInteger(input.viewDistance) &&
          input.viewDistance >= 2
        ? {
          viewDistance: Math.min(input.viewDistance, tierLimits.maxViewDistance),
        }
        : {}),
      updatedAt: this.now().toISOString(),
    };

    const result = await this.service.setServiceModpack({
      accountId: input.accountId,
      serviceId: input.serviceId,
      modpack,
      consumeBundleId: input.bundleId,
    });
    if (input.bundleId && bundleBlobKey && result.modpack?.bundleBlobKey === bundleBlobKey) {
      lodge("bundle_committed", { service: result.serviceId, revision: input.bundleId });
    }
    return result;
  }

  async prepareAgentSnapshot(input: {
    agentToken: string;
    recoveryOnly?: boolean;
    stopReason?: string;
    sha256: string;
    sizeBytes: number;
  }) {
    let serviceId: string | undefined;
    let stage: PrepareStage = "transaction";
    try {
      const prepared = await this.service.prepareAgentSnapshot({
        ...input,
        onResolvedService: (id) => { serviceId = id; },
        blobPrefix: this.blobPrefix(),
        resolveBlobRegion: (regionCode) =>
          this.resolveConfiguredBlobRegion(regionCode),
      });
      stage = prepared.blobRegion ? "regional_signer" : "default_signer";
      const signer = await this.getBlobSigner(prepared.blobRegion);
      stage = "presign";
      const signed = await signer.presign(prepared.blobKey, "PUT", 900);
      return {
        revisionId: prepared.revisionId,
        recoveryOnly: prepared.recoveryOnly,
        uploadUrl: signed.url,
        headers: signed.headers ?? {},
      };
    } catch (error) {
      lodge("snapshot_prepare_failed", {
        service: serviceId,
        reason: prepareReason(error, "snapshot", stage),
      });
      throw error;
    }
  }

  async commitAgentSnapshot(input: {
    agentToken: string;
    recoveryOnly?: boolean;
    stopReason?: string;
    revisionId: string;
    sha256: string;
    sizeBytes: number;
  }) {
    return await this.service.commitAgentSnapshot({
      ...input,
      verifyBlobExact: async (target) => {
        const signer = await this.getBlobSigner(target.blobRegion);
        return await signer.verifyExact({
          key: target.key,
          sha256: target.sha256,
          sizeBytes: target.sizeBytes,
        });
      },
    });
  }
}

export function computeDedicatedV1JvmXmx(memoryGiB: number): string {
  if (memoryGiB >= 16) return "12G";
  if (memoryGiB >= 8) return "6G";
  if (memoryGiB >= 6) return "4608M";
  return "2560M";
}

export function computeActualRuntimeSeconds(
  readyAtIso: string | undefined,
  stoppedAtIso: string,
): number {
  if (!readyAtIso) return 0;
  const startMs = Date.parse(readyAtIso);
  const stopMs = Date.parse(stoppedAtIso);
  if (
    !Number.isFinite(startMs) || !Number.isFinite(stopMs) || stopMs <= startMs
  ) {
    return 0;
  }
  return Math.floor((stopMs - startMs) / 1000);
}

type PrepareStage = "lookup" | "transaction" | "regional_signer" | "default_signer" | "presign";

function prepareReason(error: unknown, operation: "world" | "bundle" | "snapshot", stage: PrepareStage) {
  const signing = stage !== "lookup" && stage !== "transaction";
  if (!(error instanceof AccountError) || error.status >= 500) {
    try {
      console.warn(JSON.stringify({
        event: "blob_prepare_failure_stage", operation, stage,
        status: error instanceof AccountError ? error.status : "unknown",
      }));
    } catch {
      // Diagnostics must not replace the original failure.
    }
  }
  if (error instanceof AccountError) {
    const code = error.code.split(":", 1)[0];
    if (!signing || code.startsWith("azure_blob_")) return code;
  }
  return signing ? "signing" : "other";
}
