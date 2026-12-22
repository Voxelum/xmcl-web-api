import { AccountError } from "../account.ts";
import { createAzureBlobSasSigner } from "../azureBlobSas.ts";

export interface SecretBindingLike {
  get(): Promise<string>;
}

export type SecretValue = string | SecretBindingLike | undefined;

export async function readDedicatedSecret(
  value: SecretValue,
): Promise<string | undefined> {
  if (typeof value === "string") return value || undefined;
  if (value && typeof value.get === "function") {
    const resolved = await value.get();
    return resolved || undefined;
  }
  return undefined;
}

export interface DedicatedV1BlobSigner {
  presign(
    key: string,
    method: "GET" | "PUT" | "HEAD",
    expiresInSeconds: number,
  ): Promise<{ url: string; headers?: Record<string, string> }>;
  verifyExact(input: {
    key: string;
    sha256: string;
    sizeBytes: number;
  }): Promise<boolean>;
  headObject?(
    key: string,
  ): Promise<{ exists: boolean; contentLength?: number }>;
}

export interface DedicatedV1BlobEnv {
  XMCL_AZURE_BLOB_ENDPOINT?: string;
  XMCL_AZURE_BLOB_CONTAINER?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_NAME?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_KEY?: SecretValue;
  MOT_V1_AZURE_BLOB_REGIONS_JSON?: string;
  MOT_V1_AZURE_BLOB_REGION_KEYS_JSON?: SecretValue;
}

export interface DedicatedV1BlobDeps {
  blob?: DedicatedV1BlobSigner;
  blobForRegion?: (regionCode?: string) => DedicatedV1BlobSigner | undefined;
}

export interface DedicatedV1BlobRegionConfig {
  accountName: string;
  endpoint: string;
  container: string;
}

export function parseBlobRegions(
  rawJson?: string,
): Record<string, DedicatedV1BlobRegionConfig> {
  const raw = rawJson?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, DedicatedV1BlobRegionConfig> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const accountName = typeof rec.accountName === "string"
        ? rec.accountName.trim()
        : "";
      const container = typeof rec.container === "string"
        ? rec.container.trim()
        : "";
      const endpoint = typeof rec.endpoint === "string" && rec.endpoint.trim()
        ? rec.endpoint.trim()
        : accountName
        ? `https://${accountName}.blob.core.windows.net`
        : "";
      if (k.trim() && accountName && container && endpoint) {
        out[k.trim().toLowerCase()] = { accountName, endpoint, container };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function parseBlobRegionKeys(
  rawSecret?: SecretValue,
): Promise<Record<string, string>> {
  const raw = await readDedicatedSecret(rawSecret);
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim() && k.trim()) {
        out[k.trim().toLowerCase()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveConfiguredBlobRegion(
  env: Pick<DedicatedV1BlobEnv, "MOT_V1_AZURE_BLOB_REGIONS_JSON">,
  regionCode?: string,
): string | undefined {
  const normalized = regionCode?.trim().toLowerCase();
  if (!normalized) return undefined;
  const regions = parseBlobRegions(env.MOT_V1_AZURE_BLOB_REGIONS_JSON);
  return regions[normalized] ? normalized : undefined;
}

// Keep full-object verification bounded below the Agent's 120s control-plane timeout.
const DEDICATED_BLOB_TIMEOUT_MS = 90_000;

export async function resolveBlobSigner(
  env: DedicatedV1BlobEnv,
  deps: DedicatedV1BlobDeps,
  regionCode?: string,
): Promise<DedicatedV1BlobSigner> {
  const normalizedRegion = regionCode?.trim().toLowerCase() || undefined;
  if (deps.blobForRegion) {
    const injected = deps.blobForRegion(normalizedRegion);
    if (injected) return injected;
  }
  if (deps.blob) return deps.blob;

  if (normalizedRegion) {
    const regionConfig = parseBlobRegions(
      env.MOT_V1_AZURE_BLOB_REGIONS_JSON,
    )[normalizedRegion];
    if (regionConfig) {
      const regionKeys = await parseBlobRegionKeys(
        env.MOT_V1_AZURE_BLOB_REGION_KEYS_JSON,
      );
      const accountKey = regionKeys[normalizedRegion];
      if (!accountKey) {
        throw new AccountError(
          503,
          `azure_blob_region_key_not_configured:${normalizedRegion}`,
        );
      }
      const signer = createAzureBlobSasSigner({
        endpoint: regionConfig.endpoint,
        container: regionConfig.container,
        accountName: regionConfig.accountName,
        accountKey,
      }, DEDICATED_BLOB_TIMEOUT_MS);
      if (!signer) {
        throw new AccountError(
          503,
          `azure_blob_region_invalid:${normalizedRegion}`,
        );
      }
      return signer;
    }
  }

  const accountKey = await readDedicatedSecret(
    env.XMCL_AZURE_STORAGE_ACCOUNT_KEY,
  );
  const endpoint = env.XMCL_AZURE_BLOB_ENDPOINT;
  const container = env.XMCL_AZURE_BLOB_CONTAINER;
  const accountName = env.XMCL_AZURE_STORAGE_ACCOUNT_NAME;
  if (!accountKey || !endpoint || !container || !accountName) {
    throw new AccountError(503, "azure_blob_not_configured");
  }
  const signer = createAzureBlobSasSigner({
    endpoint,
    container,
    accountName,
    accountKey,
  }, DEDICATED_BLOB_TIMEOUT_MS);
  if (!signer) {
    throw new AccountError(503, "azure_blob_not_configured");
  }
  return signer;
}
