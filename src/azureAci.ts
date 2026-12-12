/**
 * Azure Container Instances (ACI) compute provider for Dedicated Rental v1.
 *
 * Pure `fetch`-based (100% Cloudflare Workers & Deno compatible, zero Azure SDK
 * dependency). Uses OAuth2 Client Credentials against Microsoft Entra ID to
 * obtain ARM tokens (cached in-memory with a 60-second refresh buffer) and
 * manages `Microsoft.ContainerInstance/containerGroups` resources via ARM REST
 * API `2023-05-01`.
 *
 * `bootstrapMode` is `"container-env"`: the `xmcl-dedicated-agent` container is
 * launched directly with `XMCL_AGENT_CONFIG_JSON` passed in `secureValue` so
 * `enrollmentToken` and other secrets are never exposed in ARM GET responses.
 */

import type {
  DedicatedComputeBootstrapMode,
  DedicatedComputeCreateInput,
  DedicatedComputeCreateReceipt,
  DedicatedComputeInstance,
  DedicatedComputeInstanceStatus,
  DedicatedComputeProvider,
  DedicatedComputeProviderKind,
} from "./dedicatedComputeProvider.ts";

export const AZURE_ACI_API_VERSION = "2023-05-01";
export const AZURE_ARM_BASE_URL = "https://management.azure.com";
export const AZURE_LOGIN_BASE_URL = "https://login.microsoftonline.com";
export const AZURE_ARM_SCOPE = "https://management.azure.com/.default";

/**
 * Default mapping from logical XMCL offer `regionCode` to Azure ARM location.
 * Any unrecognized valid Azure region string (e.g. `eastasia`, `japaneast`,
 * `taiwannorth`) is passed through directly.
 */
export const DEFAULT_AZURE_ACI_REGION_MAP: Readonly<Record<string, string>> = {
  "cn-taiwan-2": "taiwannorth",
  "sgp-singapore-1": "southeastasia",
  "ger-frankfurt-1": "germanywestcentral",
  "us-siliconvalley-2": "westus2",
  "br-saopaulo-1": "brazilsouth",
};

const TOKEN_REFRESH_BUFFER_MS = 60_000;
const ERROR_SNIPPET_MAX_CHARS = 300;
const MAX_LIST_PAGES = 100;

export class AzureAciError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "AzureAciError";
    this.status = status;
    this.code = code;
  }
}

export interface AzureAciRegistryCredentials {
  server: string;
  username: string;
  password: string;
}

export interface AzureAciProviderOptions {
  subscriptionId: string;
  resourceGroup: string;
  /** Container image for `xmcl-dedicated-agent` (e.g. `ghcr.io/voxelum/xmcl-dedicated-agent:latest`). */
  containerImage: string;
  /** Entra ID tenant ID (required unless `accessToken` is supplied). */
  tenantId?: string;
  /** Entra ID app registration client ID (required unless `accessToken` is supplied). */
  clientId?: string;
  /** Entra ID app registration client secret (required unless `accessToken` is supplied). */
  clientSecret?: string;
  /** Optional static ARM bearer token override (for testing or local dev). */
  accessToken?: string;
  /** Optional private registry credentials (e.g. ACR). Omit for public images like GHCR. */
  registryCredentials?: AzureAciRegistryCredentials;
  /** Optional overrides/additions for logical `regionCode` -> Azure ARM location mapping. */
  regionMap?: Record<string, string>;
  /** Optional custom ARM base URL (default: `https://management.azure.com`). */
  armBaseUrl?: string;
  /** Optional custom Entra login base URL (default: `https://login.microsoftonline.com`). */
  loginBaseUrl?: string;
  /** Optional custom `fetch` implementation. */
  fetch?: typeof fetch;
  /** Optional clock for token cache expiry tests. */
  now?: () => number;
}

interface AzureContainerGroupPort {
  protocol?: string;
  port?: number;
}

interface AzureContainerGroupResponse {
  id?: string;
  name?: string;
  location?: string;
  tags?: Record<string, string>;
  properties?: {
    provisioningState?: string;
    instanceView?: {
      state?: string;
    };
    ipAddress?: {
      ip?: string;
      type?: string;
      ports?: AzureContainerGroupPort[];
    };
  };
}

interface AzureContainerGroupListResponse {
  value?: AzureContainerGroupResponse[];
  nextLink?: string;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

/**
 * Sanitize an instance name to Azure Container Group naming rules:
 * lowercase alphanumeric + hyphens, 1-63 chars, starting and ending with
 * alphanumeric.
 */
export function sanitizeAciContainerGroupName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  if (!cleaned) {
    throw new AzureAciError("ACI container group name is empty after sanitization");
  }
  return cleaned;
}

/**
 * Resolve a logical `regionCode` (e.g. `cn-taiwan-2`) to an Azure ARM location
 * (e.g. `taiwannorth`). If `regionCode` is not in the map, passes it through
 * when it looks like a valid Azure region string (`^[a-z0-9]+$`).
 */
export function resolveAzureAciLocation(
  regionCode: string,
  regionMap?: Record<string, string>,
): string {
  const normalized = regionCode.trim().toLowerCase();
  if (regionMap && normalized in regionMap) {
    return regionMap[normalized];
  }
  if (normalized in DEFAULT_AZURE_ACI_REGION_MAP) {
    return DEFAULT_AZURE_ACI_REGION_MAP[normalized];
  }
  if (/^[a-z][a-z0-9]{1,31}$/.test(normalized)) {
    return normalized;
  }
  throw new AzureAciError(
    `Unsupported Azure ACI regionCode: ${regionCode}`,
  );
}

/**
 * Map Azure Container Group `provisioningState` and `instanceView.state` to
 * the provider-agnostic `DedicatedComputeInstanceStatus`.
 */
export function mapAzureAciStatus(
  provisioningState?: string,
  instanceViewState?: string,
): DedicatedComputeInstanceStatus {
  const prov = (provisioningState ?? "").trim().toLowerCase();
  const view = (instanceViewState ?? "").trim().toLowerCase();

  if (prov === "deleting") return "DELETING";
  if (prov === "failed") return "FAILED";

  if (view === "terminated" || view === "stopped") return "STOPPED";
  if (view === "failed") return "FAILED";
  if (prov === "succeeded" && view === "running") return "RUNNING";
  if (
    prov === "creating" ||
    prov === "pending" ||
    prov === "updating" ||
    prov === "waiting" ||
    view === "pending" ||
    view === "waiting" ||
    view === "creating"
  ) {
    return "CREATING";
  }
  if (view === "running") return "RUNNING";
  if (prov === "succeeded") return "CREATING";

  return "CREATING";
}

function truncateSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ERROR_SNIPPET_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, ERROR_SNIPPET_MAX_CHARS)}...`;
}

function extractArmErrorSnippet(
  status: number,
  rawBody: string,
): { message: string; code?: string } {
  let code: string | undefined;
  let detail = "";
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: string; message?: string };
      error_description?: string;
    };
    if (parsed?.error) {
      if (typeof parsed.error.code === "string") code = parsed.error.code;
      if (typeof parsed.error.message === "string") {
        detail = parsed.error.message;
      }
    } else if (typeof parsed?.error_description === "string") {
      detail = parsed.error_description;
    }
  } catch {
    detail = rawBody;
  }
  const snippet = truncateSnippet(detail || rawBody || `HTTP ${status}`);
  return {
    code,
    message: code
      ? `Azure ACI HTTP ${status} (${code}): ${snippet}`
      : `Azure ACI HTTP ${status}: ${snippet}`,
  };
}

export class AzureAciComputeProvider implements DedicatedComputeProvider {
  readonly kind: DedicatedComputeProviderKind = "azure-aci";
  readonly billingModel = "hourly_on_demand" as const;
  readonly bootstrapMode: DedicatedComputeBootstrapMode = "container-env";

  resolvePrecomputedInstanceId(instanceName: string): string {
    return sanitizeAciContainerGroupName(instanceName);
  }

  async listOrphanCandidates(
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]> {
    return await this.listInstances("*", undefined, signal);
  }

  private readonly subscriptionId: string;
  private readonly resourceGroup: string;
  private readonly containerImage: string;
  private readonly tenantId?: string;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly staticAccessToken?: string;
  private readonly registryCredentials?: AzureAciRegistryCredentials;
  private readonly regionMap?: Record<string, string>;
  private readonly armBaseUrl: string;
  private readonly loginBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  private cachedToken?: CachedToken;
  private inflightToken?: Promise<string>;

  constructor(options: AzureAciProviderOptions) {
    if (!options.subscriptionId?.trim()) {
      throw new AzureAciError("Azure ACI subscriptionId is required");
    }
    if (!options.resourceGroup?.trim()) {
      throw new AzureAciError("Azure ACI resourceGroup is required");
    }
    if (!options.containerImage?.trim()) {
      throw new AzureAciError("Azure ACI containerImage is required");
    }
    if (
      !options.accessToken &&
      (!options.tenantId || !options.clientId || !options.clientSecret)
    ) {
      throw new AzureAciError(
        "Azure ACI requires either accessToken or tenantId + clientId + clientSecret",
      );
    }

    this.subscriptionId = options.subscriptionId.trim();
    this.resourceGroup = options.resourceGroup.trim();
    this.containerImage = options.containerImage.trim();
    this.tenantId = options.tenantId?.trim();
    this.clientId = options.clientId?.trim();
    this.clientSecret = options.clientSecret;
    this.staticAccessToken = options.accessToken;
    this.registryCredentials = options.registryCredentials;
    this.regionMap = options.regionMap;
    this.armBaseUrl = (options.armBaseUrl ?? AZURE_ARM_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.loginBaseUrl = (options.loginBaseUrl ?? AZURE_LOGIN_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
  }

  private containerGroupUrl(containerGroupName: string): string {
    return `${this.armBaseUrl}/subscriptions/${
      encodeURIComponent(this.subscriptionId)
    }/resourceGroups/${
      encodeURIComponent(this.resourceGroup)
    }/providers/Microsoft.ContainerInstance/containerGroups/${
      encodeURIComponent(containerGroupName)
    }?api-version=${AZURE_ACI_API_VERSION}`;
  }

  private containerGroupsListUrl(): string {
    return `${this.armBaseUrl}/subscriptions/${
      encodeURIComponent(this.subscriptionId)
    }/resourceGroups/${
      encodeURIComponent(this.resourceGroup)
    }/providers/Microsoft.ContainerInstance/containerGroups?api-version=${AZURE_ACI_API_VERSION}`;
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.staticAccessToken) return this.staticAccessToken;

    const nowMs = this.now();
    if (
      this.cachedToken &&
      this.cachedToken.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > nowMs
    ) {
      return this.cachedToken.accessToken;
    }

    if (this.inflightToken) {
      return await this.inflightToken;
    }

    const tokenPromise = this.fetchAccessToken(signal);
    this.inflightToken = tokenPromise;
    try {
      return await tokenPromise;
    } finally {
      if (this.inflightToken === tokenPromise) {
        this.inflightToken = undefined;
      }
    }
  }

  private async fetchAccessToken(signal?: AbortSignal): Promise<string> {
    const url = `${this.loginBaseUrl}/${
      encodeURIComponent(this.tenantId!)
    }/oauth2/v2.0/token`;

    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.clientId!,
      client_secret: this.clientSecret!,
      scope: AZURE_ARM_SCOPE,
    });

    const resp = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal,
    });

    const rawText = await resp.text();
    if (!resp.ok) {
      const { message, code } = extractArmErrorSnippet(resp.status, rawText);
      throw new AzureAciError(
        `Azure OAuth2 token request failed: ${message}`,
        resp.status,
        code,
      );
    }

    let parsed: { access_token?: string; expires_in?: number | string };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AzureAciError(
        "Azure OAuth2 token response was not valid JSON",
        resp.status,
      );
    }

    if (
      typeof parsed.access_token !== "string" ||
      parsed.access_token.length === 0
    ) {
      throw new AzureAciError(
        "Azure OAuth2 token response missing access_token",
        resp.status,
      );
    }

    const expiresInSec = Number(parsed.expires_in ?? 3600);
    const ttlMs = Number.isFinite(expiresInSec) && expiresInSec > 0
      ? expiresInSec * 1000
      : 3600_000;

    this.cachedToken = {
      accessToken: parsed.access_token,
      expiresAtMs: this.now() + ttlMs,
    };

    return parsed.access_token;
  }

  private async armRequest(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const token = await this.getAccessToken(signal);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    return await this.fetchFn(url, {
      ...init,
      headers,
      signal,
    });
  }

  private toComputeInstance(
    cg: AzureContainerGroupResponse,
    fallbackId: string,
    fallbackRegion?: string,
  ): DedicatedComputeInstance {
    const id = cg.name || fallbackId;
    const regionCode = cg.tags?.["xmcl-region"] || cg.location ||
      fallbackRegion || "";
    const provisioningState = cg.properties?.provisioningState;
    const instanceViewState = cg.properties?.instanceView?.state;
    const address = cg.properties?.ipAddress?.ip || undefined;
    const port = cg.properties?.ipAddress?.ports?.[0]?.port;

    return {
      id,
      name: cg.name || fallbackId,
      regionCode,
      status: mapAzureAciStatus(provisioningState, instanceViewState),
      pendingStatus: instanceViewState || provisioningState || undefined,
      address,
      port,
    };
  }

  async createInstance(
    input: DedicatedComputeCreateInput,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeCreateReceipt> {
    if (!input.agentConfigJson) {
      throw new AzureAciError(
        "Azure ACI requires agentConfigJson for container-env bootstrap",
      );
    }

    const containerGroupName = sanitizeAciContainerGroupName(
      input.instanceName,
    );
    const location = resolveAzureAciLocation(input.regionCode, this.regionMap);

    const properties: Record<string, unknown> = {
      osType: "Linux",
      restartPolicy: "Never",
      ipAddress: {
        type: "Public",
        ports: [{ protocol: "TCP", port: input.mcPort }],
      },
      containers: [
        {
          name: "mc-agent",
          properties: {
            image: this.containerImage,
            resources: {
              requests: {
                cpu: input.vcpu,
                memoryInGB: input.memoryGiB,
              },
            },
            ports: [{ protocol: "TCP", port: input.mcPort }],
            environmentVariables: [
              {
                name: "XMCL_AGENT_CONFIG_JSON",
                secureValue: input.agentConfigJson,
              },
            ],
          },
        },
      ],
    };

    if (this.registryCredentials) {
      properties.imageRegistryCredentials = [
        {
          server: this.registryCredentials.server,
          username: this.registryCredentials.username,
          password: this.registryCredentials.password,
        },
      ];
    }

    const payload = {
      location,
      tags: {
        ...input.tags,
        "xmcl-managed": "dedicated-v1",
        "xmcl-region": input.regionCode,
      },
      properties,
    };

    const resp = await this.armRequest(
      this.containerGroupUrl(containerGroupName),
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
      signal,
    );

    const rawText = await resp.text();
    if (!resp.ok) {
      const { message, code } = extractArmErrorSnippet(resp.status, rawText);
      throw new AzureAciError(message, resp.status, code);
    }

    let body: AzureContainerGroupResponse = {};
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText) as AzureContainerGroupResponse;
      } catch {
        // Ignore empty/non-JSON body on 201/202 if ARM omits it
      }
    }

    return {
      instanceId: containerGroupName,
      ip: body.properties?.ipAddress?.ip || undefined,
      status: mapAzureAciStatus(
        body.properties?.provisioningState,
        body.properties?.instanceView?.state,
      ),
    };
  }

  async getInstance(
    instanceId: string,
    regionCode?: string,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance | undefined> {
    const containerGroupName = sanitizeAciContainerGroupName(instanceId);
    const resp = await this.armRequest(
      this.containerGroupUrl(containerGroupName),
      { method: "GET" },
      signal,
    );

    if (resp.status === 404) {
      return undefined;
    }

    const rawText = await resp.text();
    if (!resp.ok) {
      const { message, code } = extractArmErrorSnippet(resp.status, rawText);
      throw new AzureAciError(message, resp.status, code);
    }

    let body: AzureContainerGroupResponse;
    try {
      body = JSON.parse(rawText) as AzureContainerGroupResponse;
    } catch {
      throw new AzureAciError(
        "Azure ACI GET response was not valid JSON",
        resp.status,
      );
    }

    return this.toComputeInstance(body, containerGroupName, regionCode);
  }

  async listInstances(
    regionCode: string,
    _zoneCode?: string,
    signal?: AbortSignal,
  ): Promise<DedicatedComputeInstance[]> {
    const matchAll = regionCode === "*";
    const targetLocation = matchAll
      ? undefined
      : resolveAzureAciLocation(regionCode, this.regionMap);

    const results: DedicatedComputeInstance[] = [];
    let nextUrl: string | undefined = this.containerGroupsListUrl();

    for (let page = 0; page < MAX_LIST_PAGES && nextUrl; page += 1) {
      const resp = await this.armRequest(nextUrl, { method: "GET" }, signal);
      const rawText = await resp.text();
      if (!resp.ok) {
        const { message, code } = extractArmErrorSnippet(resp.status, rawText);
        throw new AzureAciError(message, resp.status, code);
      }

      let body: AzureContainerGroupListResponse;
      try {
        body = JSON.parse(rawText) as AzureContainerGroupListResponse;
      } catch {
        throw new AzureAciError(
          "Azure ACI list response was not valid JSON",
          resp.status,
        );
      }

      const items = Array.isArray(body.value) ? body.value : [];
      for (const cg of items) {
        if (!matchAll) {
          const tagRegion = cg.tags?.["xmcl-region"]?.toLowerCase();
          const cgLocation = cg.location?.toLowerCase();
          const matchesRegion =
            tagRegion === regionCode.toLowerCase() ||
            cgLocation === targetLocation?.toLowerCase();
          if (!matchesRegion) continue;
        }
        if (cg.name) {
          results.push(this.toComputeInstance(cg, cg.name, regionCode));
        }
      }

      nextUrl = typeof body.nextLink === "string" && body.nextLink.length > 0
        ? body.nextLink
        : undefined;
    }

    return results;
  }

  async deleteInstance(
    instanceId: string,
    _regionCode?: string,
    signal?: AbortSignal,
  ): Promise<{ asyncTaskUUID?: string }> {
    const containerGroupName = sanitizeAciContainerGroupName(instanceId);
    const resp = await this.armRequest(
      this.containerGroupUrl(containerGroupName),
      { method: "DELETE" },
      signal,
    );

    if (resp.status === 404) {
      return {};
    }

    if (!resp.ok) {
      const rawText = await resp.text();
      const { message, code } = extractArmErrorSnippet(resp.status, rawText);
      throw new AzureAciError(message, resp.status, code);
    }

    // Drain response body cleanly
    await resp.text().catch(() => {});
    return {};
  }
}
