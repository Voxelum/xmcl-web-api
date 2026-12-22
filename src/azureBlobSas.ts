import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const serviceVersion = "2023-11-03";

export interface AzureBlobSasConfig {
  endpoint: string;
  container: string;
  accountName: string;
  accountKey: string;
  now?: () => Date;
}

export interface AzureBlobSignedObject {
  key: string;
  method: "GET" | "PUT";
  url: string;
  expiresAt: string;
  headers?: Record<string, string>;
}

export type AzureBlobOperation =
  | { kind: "block"; blockId: string }
  | { kind: "block-list-read" }
  | { kind: "block-list-write" };

export class AzureBlobSasError extends Error {}

export class AzureBlobSasSigner {
  private readonly endpoint: URL;
  private readonly signingKey: Uint8Array;
  private readonly now: () => Date;

  constructor(
    private readonly config: AzureBlobSasConfig,
    private readonly fetchImpl: typeof fetch = (input, init) =>
      globalThis.fetch(input, init),
    private readonly requestTimeoutMs = 30_000,
  ) {
    this.endpoint = validateConfig(config);
    this.signingKey = decodeBase64(config.accountKey);
    this.now = config.now ?? (() => new Date());
  }

  async presign(
    key: string,
    method: "GET" | "PUT",
    expiresInSeconds: number,
  ): Promise<AzureBlobSignedObject> {
    const signed = await this.presignObject(
      key,
      method,
      expiresInSeconds,
      method === "PUT" ? "c" : undefined,
    );
    return {
      key,
      method,
      url: signed.url,
      expiresAt: signed.expiresAt,
      ...(method === "PUT"
        ? {
          headers: {
            "if-none-match": "*",
            "x-ms-blob-type": "BlockBlob",
          },
        }
        : {}),
    };
  }

  async presignOperation(
    key: string,
    method: "GET" | "PUT",
    operation: AzureBlobOperation,
    expiresInSeconds: number,
  ): Promise<AzureBlobSignedObject> {
    if (method === "PUT" && operation.kind === "block") {
      throw new AzureBlobSasError(
        "direct Azure Blob block grants are not operation-bound",
      );
    }
    if (
      operation.kind === "block" &&
      (!operation.blockId || operation.blockId.length > 128)
    ) {
      throw new AzureBlobSasError("invalid Azure Blob block id");
    }
    const signed = await this.presignObject(
      key,
      method,
      expiresInSeconds,
      method === "PUT" ? "rcw" : undefined,
    );
    const url = new URL(signed.url);
    if (operation.kind === "block") {
      url.searchParams.set("comp", "block");
      url.searchParams.set("blockid", operation.blockId);
    } else {
      url.searchParams.set("comp", "blocklist");
      if (operation.kind === "block-list-read") {
        url.searchParams.set("blocklisttype", "uncommitted");
      }
    }
    return {
      key,
      method,
      url: url.toString(),
      expiresAt: signed.expiresAt,
      ...(method === "PUT" && operation.kind === "block-list-write"
        ? { headers: { "if-none-match": "*" } }
        : {}),
    };
  }

  async deleteExact(keys: readonly string[]) {
    for (const key of keys) {
      const signed = await this.presignObject(key, "DELETE", 60);
      const response = await fetch(signed.url, {
        method: "DELETE",
        redirect: "manual",
      });
      if (
        response.redirected ||
        (response.url && response.url !== signed.url) ||
        (!response.ok && response.status !== 404)
      ) {
        throw new AzureBlobSasError("exact Azure Blob deletion failed");
      }
    }
  }

  async presignDelete(key: string, etag: string, expiresInSeconds = 60) {
    if (!/^"[^"]+"$/.test(etag)) {
      throw new AzureBlobSasError("invalid Azure Blob ETag");
    }
    const signed = await this.presignObject(key, "DELETE", expiresInSeconds);
    return {
      key,
      method: "DELETE" as const,
      url: signed.url,
      expiresAt: signed.expiresAt,
      headers: { "if-match": etag },
    };
  }

  async presignInternalCopySource(
    key: string,
    expiresInSeconds = 24 * 60 * 60,
  ) {
    const signed = await this.presignObject(
      key,
      "GET",
      expiresInSeconds,
      undefined,
      24 * 60 * 60,
    );
    return {
      key,
      method: "GET" as const,
      url: signed.url,
      expiresAt: signed.expiresAt,
    };
  }

  async headObject(key: string): Promise<{ exists: boolean; contentLength?: number }> {
    const signed = await this.presign(key, "GET", 60);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(signed.url, {
        method: "HEAD",
        redirect: "manual",
        headers: { "x-ms-version": serviceVersion },
        signal: controller.signal,
      }).catch(() => undefined);
      if (!response || response.redirected || response.status !== 200) {
        return { exists: false };
      }
      const rawLength = response.headers.get("content-length");
      const contentLength = rawLength !== null ? Number(rawLength) : NaN;
      return {
        exists: true,
        ...(Number.isSafeInteger(contentLength) && contentLength >= 0
          ? { contentLength }
          : {}),
      };
    } catch {
      return { exists: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyExact(input: {
    key: string;
    sha256: string;
    sizeBytes: number;
  }) {
    if (
      !/^[a-f0-9]{64}$/.test(input.sha256) ||
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 1
    ) return false;
    const signed = await this.presign(input.key, "GET", 60);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(signed.url, {
        method: "GET",
        redirect: "manual",
        headers: { "x-ms-version": serviceVersion },
        signal: controller.signal,
      }).catch(() => undefined);
      if (
        !response || response.redirected ||
        response.status !== 200 ||
        Number(response.headers.get("content-length")) !== input.sizeBytes ||
        !response.body
      ) return false;
      const digest = createHash("sha256");
      let size = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > input.sizeBytes) return false;
          digest.update(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return size === input.sizeBytes && digest.digest("hex") === input.sha256;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async presignObject(
    key: string,
    method: "GET" | "PUT" | "DELETE",
    expiresInSeconds: number,
    permission?: "c" | "rcw",
    maximumExpirySeconds = 15 * 60,
  ) {
    if (!validObjectKey(key)) {
      throw new AzureBlobSasError("invalid Azure Blob object key");
    }
    if (
      !Number.isSafeInteger(expiresInSeconds) ||
      expiresInSeconds < 1 ||
      expiresInSeconds > maximumExpirySeconds
    ) {
      throw new AzureBlobSasError("invalid Azure Blob SAS expiry");
    }
    const now = this.now();
    const startsAt = azureTimestamp(new Date(now.getTime() - 5 * 60_000));
    const expiresAt = azureTimestamp(
      new Date(now.getTime() + expiresInSeconds * 1_000),
    );
    const permissions = method === "GET"
      ? "r"
      : method === "PUT"
      ? permission ?? "c"
      : "d";
    const canonicalResource =
      `/blob/${this.config.accountName}/${this.config.container}/${key}`;
    const stringToSign = [
      permissions,
      startsAt,
      expiresAt,
      canonicalResource,
      "",
      "",
      "https",
      serviceVersion,
      "b",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ].join("\n");
    const signature = await hmacBase64(this.signingKey, stringToSign);
    const url = new URL(this.endpoint);
    url.pathname = `/${encodeURIComponent(this.config.container)}/${
      key.split("/").map(encodeURIComponent).join("/")
    }`;
    url.search = new URLSearchParams({
      sp: permissions,
      st: startsAt,
      se: expiresAt,
      spr: "https",
      sv: serviceVersion,
      sr: "b",
      sig: signature,
    }).toString();
    return { url: url.toString(), expiresAt };
  }
}

function azureTimestamp(value: Date) {
  return value.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function createAzureBlobSasSigner(
  config?: Partial<AzureBlobSasConfig>,
  requestTimeoutMs?: number,
): AzureBlobSasSigner | undefined {
  if (
    !config?.endpoint || !config.container || !config.accountName ||
    !config.accountKey
  ) {
    return undefined;
  }
  return new AzureBlobSasSigner(config as AzureBlobSasConfig, undefined, requestTimeoutMs);
}

function validateConfig(config: AzureBlobSasConfig) {
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpoint);
  } catch {
    throw new AzureBlobSasError("invalid Azure Blob endpoint");
  }
  if (
    endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
    endpoint.search || endpoint.hash || endpoint.pathname !== "/" ||
    endpoint.hostname !== `${config.accountName}.blob.core.windows.net` ||
    !/^[a-z0-9]{3,24}$/.test(config.accountName) ||
    !/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(config.container) ||
    config.container.includes("--")
  ) {
    throw new AzureBlobSasError("invalid Azure Blob signer configuration");
  }
  const keyBytes = decodeBase64(config.accountKey).length;
  if (keyBytes < 32 || keyBytes > 128) {
    throw new AzureBlobSasError("invalid Azure Blob account key");
  }
  return endpoint;
}

function validObjectKey(value: string) {
  return value.length > 0 && value.length <= 1_024 &&
    !value.startsWith("/") && !value.includes("\\") &&
    value.split("/").every((part) => part && part !== "." && part !== "..");
}

async function hmacBase64(key: Uint8Array, value: string) {
  const imported = await crypto.subtle.importKey(
    "raw",
    key as unknown as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", imported, encoder.encode(value)),
  );
  return encodeBase64(signature);
}

function decodeBase64(value: string) {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new AzureBlobSasError("invalid Azure Blob account key");
  }
}

function encodeBase64(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}
