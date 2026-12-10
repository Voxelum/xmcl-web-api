import { AccountError } from "./account.ts";

/**
 * Valid DNS label for Dedicated Rental v1 subdomains:
 * 3–32 chars, lowercase letters/digits/hyphens, starting and ending with alphanumeric.
 */
export const DEDICATED_V1_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;

export const DEDICATED_V1_RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "api-staging",
  "ai",
  "ai-staging",
  "signaling",
  "signaling-staging",
  "play",
  "play-staging",
  "staging",
  "admin",
  "support",
  "billing",
  "mail",
  "ns1",
  "ns2",
  "ftp",
  "cdn",
  "status",
  "auth",
  "oauth",
  "xmcl",
  "together",
  "localhost",
  "root",
]);

function isValidSubdomainLabel(normalized: string): boolean {
  return (
    normalized.length >= 3 &&
    normalized.length <= 32 &&
    DEDICATED_V1_SUBDOMAIN_RE.test(normalized)
  );
}

/**
 * Validates and normalizes a user-supplied subdomain label.
 * Throws AccountError(422, "invalid_subdomain") or AccountError(422, "subdomain_reserved").
 */
export function validateSubdomainLabel(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!isValidSubdomainLabel(normalized)) {
    throw new AccountError(422, "invalid_subdomain");
  }
  if (DEDICATED_V1_RESERVED_SUBDOMAINS.has(normalized)) {
    throw new AccountError(422, "subdomain_reserved");
  }
  return normalized;
}

/**
 * Best-effort sanitization of a candidate string (e.g. a server name) into a valid
 * subdomain label. Returns undefined if the sanitized result is invalid or reserved.
 */
export function sanitizeSubdomainCandidate(raw: string): string | undefined {
  const cleaned = raw
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");

  if (
    !isValidSubdomainLabel(cleaned) ||
    DEDICATED_V1_RESERVED_SUBDOMAINS.has(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

export function normalizeDnsBaseDomain(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildServiceHostname(
  subdomain: string | undefined,
  dnsBaseDomain: string | undefined,
): string | undefined {
  const base = normalizeDnsBaseDomain(dnsBaseDomain);
  if (!subdomain || !base) return undefined;
  return `${subdomain}.${base}`;
}
