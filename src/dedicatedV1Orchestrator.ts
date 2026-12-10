import { Buffer } from "node:buffer";
import { createAzureBlobSasSigner } from "./azureBlobSas.ts";
import { LightNodeOpenApiClient } from "./lightnode.ts";
import {
  type DedicatedV1SshBootstrapOptions,
  runDedicatedV1TofuSshBootstrap,
} from "./dedicatedV1Bootstrap.ts";
import type { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import { AccountError } from "./account.ts";

export interface SecretBindingLike {
  get(): Promise<string>;
}

export type SecretValue = string | SecretBindingLike | undefined;

export async function readDedicatedSecret(
  binding: SecretValue,
): Promise<string | undefined> {
  if (!binding) return undefined;
  if (typeof binding === "string") return binding;
  if (typeof binding.get === "function") return await binding.get();
  return undefined;
}

export interface DedicatedV1RuntimeEnv {
  MOT_V1_ENABLED?: string;
  LIGHTNODE_API_TOKEN?: SecretValue;
  XMCL_AZURE_BLOB_ENDPOINT?: string;
  XMCL_AZURE_BLOB_CONTAINER?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_NAME?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_KEY?: SecretValue;
  MOT_V1_BLOB_PREFIX?: string;
  MOT_V1_SSH_PRIVATE_KEY?: SecretValue;
  MOT_V1_SSH_PRIVATE_KEY_B64?: SecretValue;
  MOT_V1_LIGHTNODE_IMAGE_UUID?: string;
  MOT_V1_LIGHTNODE_FIREWALL_UUID?: string;
  MOT_V1_LIGHTNODE_SSH_KEY_UUID?: string;
  MOT_V1_AGENT_BLOB_KEY?: string;
  MOT_V1_AGENT_SHA256?: string;
  MOT_V1_SERVER_JAR_URL?: string;
  MOT_V1_SERVER_JAR_SHA256?: string;
  MOT_V1_CONTROL_PLANE_URL?: string;
}

export interface DedicatedV1RuntimeDeps {
  lightnode?: Pick<
    LightNodeOpenApiClient,
    "submitCreateInstance" | "getInstance" | "listInstances" | "submitReleaseInstance"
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
  sshBootstrap?: (
    opts: DedicatedV1SshBootstrapOptions,
  ) => Promise<{ fingerprint: string; stdout: string }>;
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

  private async getBlobSigner() {
    if (this.deps.blob) return this.deps.blob;
    const accountKey = await readDedicatedSecret(
      this.env.XMCL_AZURE_STORAGE_ACCOUNT_KEY,
    );
    const endpoint = this.env.XMCL_AZURE_BLOB_ENDPOINT;
    const container = this.env.XMCL_AZURE_BLOB_CONTAINER;
    const accountName = this.env.XMCL_AZURE_STORAGE_ACCOUNT_NAME;
    if (!accountKey || !endpoint || !container || !accountName) {
      throw new AccountError(503, "azure_blob_not_configured");
    }
    const signer = createAzureBlobSasSigner({
      endpoint,
      container,
      accountName,
      accountKey,
    });
    if (!signer) {
      throw new AccountError(503, "azure_blob_not_configured");
    }
    return signer;
  }

  private async getSshPrivateKey(): Promise<string> {
    const plain = await readDedicatedSecret(this.env.MOT_V1_SSH_PRIVATE_KEY);
    if (plain) return plain;
    const b64 = await readDedicatedSecret(this.env.MOT_V1_SSH_PRIVATE_KEY_B64);
    if (!b64) throw new AccountError(503, "ssh_private_key_not_configured");
    return Buffer.from(b64.trim(), "base64").toString("utf8");
  }

  /**
   * Submits LightNode VM creation for an already-persisted `creating` allocation.
   * Safe to call only once per allocation; if `instanceId` is already recorded,
   * returns the existing record without creating a second VM.
   */
  async provisionAllocation(allocationId: string) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
    if (alloc.instanceId) {
      return {
        allocationId: alloc.allocationId,
        instanceId: alloc.instanceId,
        createTaskUUID: alloc.createTaskUUID,
        stage: alloc.stage,
      };
    }
    const imageResourceUUID = this.env.MOT_V1_LIGHTNODE_IMAGE_UUID;
    const firewallUUID = this.env.MOT_V1_LIGHTNODE_FIREWALL_UUID;
    const sshKeyUUID = this.env.MOT_V1_LIGHTNODE_SSH_KEY_UUID;
    if (!imageResourceUUID || !firewallUUID || !sshKeyUUID) {
      throw new AccountError(503, "lightnode_profile_not_configured");
    }

    const ln = await this.getLightNode();
    try {
      const receipt = await ln.submitCreateInstance({
        packageCode: alloc.offer.packageCode,
        regionCode: alloc.offer.regionCode,
        zoneCode: alloc.offer.zoneCode,
        instanceName: alloc.instanceName,
        imageResourceUUID,
        firewallUUID,
        sshKeyUUID,
      });
      await this.service.recordCreateReceipt({
        allocationId: alloc.allocationId,
        instanceId: receipt.instanceId,
        createTaskUUID: receipt.asyncTaskUUID,
      });
      return {
        allocationId: alloc.allocationId,
        instanceId: receipt.instanceId,
        createTaskUUID: receipt.asyncTaskUUID,
        stage: alloc.stage,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.service.recordCreateReceipt({
        allocationId: alloc.allocationId,
        lastError: detail,
      });
      throw new AccountError(502, "lightnode_create_uncertain_or_failed", detail);
    }
  }

  /**
   * Reconciles live LightNode status/IP into Mongo state.
   * When a releasing allocation is confirmed absent from LightNode, automatically
   * finalizes billing settlement (actual seconds + 1h min or $0 if never ready)
   * and refunds any unused reservation.
   */
  async reconcileAllocation(allocationId: string) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");

    const ln = await this.getLightNode();
    let found = alloc.instanceId
      ? await ln.getInstance(alloc.instanceId)
      : undefined;
    if (!found) {
      const instances = await ln.listInstances(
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
        const actualSeconds = computeActualRuntimeSeconds(
          alloc.readyAt,
          alloc.stoppedAt ?? this.now().toISOString(),
        );
        const finalized = await this.service.finalizeAllocation({
          allocationId: alloc.allocationId,
          reachedReadiness: alloc.usage.reachedReadiness,
          actualSeconds,
          terminalStage: "released",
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
    const controlPlaneUrl = (
      this.env.MOT_V1_CONTROL_PLANE_URL || requestOrigin
    ).replace(/\/$/, "");

    const agentConfigJson = JSON.stringify({
      controlPlaneUrl,
      allocationId: alloc.allocationId,
      instanceId: alloc.instanceId,
      enrollmentToken: alloc.enrollmentToken,
      workDir: "/var/lib/xmcl-dedicated",
      javaPath: "java",
      xmx: "2G",
      serverPort: alloc.mcPort,
    });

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
    });

    return {
      ok: true,
      allocationId: alloc.allocationId,
      ip: alloc.ip,
      pinnedHostFingerprint: result.fingerprint,
      stdout: result.stdout,
    };
  }

  /**
   * Releases the LightNode VM. Refuses before `stage === "saved"` unless
   * `forceEmergency === true`. Automatically finalizes billing if provider
   * immediately confirms the instance is absent.
   */
  async releaseAllocation(
    allocationId: string,
    options: { forceEmergency?: boolean } = {},
  ) {
    const alloc = await this.service.getAllocationInternal(allocationId);
    if (!alloc) throw new AccountError(404, "dedicated_allocation_not_found");
    if (alloc.stage !== "saved" && !options.forceEmergency) {
      throw new AccountError(409, "refuse_release_before_save");
    }

    if (!alloc.instanceId) {
      const fin = await this.service.finalizeAllocation({
        allocationId: alloc.allocationId,
        reachedReadiness: false,
        actualSeconds: 0,
        terminalStage: "failed",
      });
      return {
        ok: true,
        allocationId: alloc.allocationId,
        confirmedAbsent: true,
        stage: fin.allocation.stage,
        charged: fin.charged,
        releasedReservation: fin.releasedReservation,
      };
    }

    const ln = await this.getLightNode();
    let deleteTaskUUID = alloc.deleteTaskUUID;
    const existing = await ln.getInstance(alloc.instanceId);
    if (existing) {
      const receipt = await ln.submitReleaseInstance(alloc.instanceId);
      deleteTaskUUID = receipt.asyncTaskUUID;
    }
    await this.service.beginRelease({
      allocationId: alloc.allocationId,
      deleteTaskUUID,
      forceEmergency: options.forceEmergency,
    });

    const remaining = await ln.listInstances(
      alloc.offer.regionCode,
      alloc.offer.zoneCode,
    );
    const stillThere = remaining.some((i) => i.id === alloc.instanceId);
    if (!stillThere) {
      const actualSeconds = computeActualRuntimeSeconds(
        alloc.readyAt,
        alloc.stoppedAt ?? this.now().toISOString(),
      );
      const fin = await this.service.finalizeAllocation({
        allocationId: alloc.allocationId,
        reachedReadiness: alloc.usage.reachedReadiness,
        actualSeconds,
        terminalStage: options.forceEmergency && !alloc.usage.reachedReadiness
          ? "failed"
          : "released",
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

  /** Outbound Agent enroll: returns agentToken, server.jar info, and optional restore SAS URL. */
  async enrollAgent(input: {
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
  }) {
    const enrolled = await this.service.enrollAgent(input);
    let restoreUrl = "";
    let restoreSha256 = "";
    if (enrolled.canonical) {
      const signer = await this.getBlobSigner();
      const signed = await signer.presign(enrolled.canonical.blobKey, "GET", 900);
      restoreUrl = signed.url;
      restoreSha256 = enrolled.canonical.sha256;
    }
    return {
      agentToken: enrolled.agentToken,
      serverJarUrl: this.env.MOT_V1_SERVER_JAR_URL || DEFAULT_MC_1201_JAR_URL,
      serverJarSha256: this.env.MOT_V1_SERVER_JAR_SHA256 ||
        DEFAULT_MC_1201_JAR_SHA256,
      restoreUrl,
      restoreSha256,
      leaseExpiresAt: enrolled.leaseExpiresAtMs,
    };
  }

  async prepareAgentSnapshot(input: {
    agentToken: string;
    sha256: string;
    sizeBytes: number;
  }) {
    const prepared = await this.service.prepareAgentSnapshot({
      ...input,
      blobPrefix: this.blobPrefix(),
    });
    const signer = await this.getBlobSigner();
    const signed = await signer.presign(prepared.blobKey, "PUT", 900);
    return {
      revisionId: prepared.revisionId,
      uploadUrl: signed.url,
      headers: signed.headers ?? {},
    };
  }

  async commitAgentSnapshot(input: {
    agentToken: string;
    revisionId: string;
    sha256: string;
    sizeBytes: number;
  }) {
    const signer = await this.getBlobSigner();
    return await this.service.commitAgentSnapshot({
      ...input,
      verifyBlobExact: (target) => signer.verifyExact(target),
    });
  }
}

export function computeActualRuntimeSeconds(
  readyAtIso: string | undefined,
  stoppedAtIso: string,
): number {
  if (!readyAtIso) return 0;
  const startMs = Date.parse(readyAtIso);
  const stopMs = Date.parse(stoppedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(stopMs) || stopMs <= startMs) {
    return 0;
  }
  return Math.floor((stopMs - startMs) / 1000);
}
