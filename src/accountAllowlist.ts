import type { Context } from "hono";
import type { AccountRuntimeResolver } from "./middleware/xmclAuth.ts";
import type { AppEnv } from "./types.ts";

export function parseAccountAllowlist(value: string | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}

/**
 * Checks whether `accountId` matches an allowlist of account IDs, OAuth
 * subjects, or identity displayNames/emails (case-insensitive).
 */
export async function isAccountInAllowlist(
  c: Context<AppEnv>,
  accountId: string,
  allowlistCsv: string | undefined,
  resolveAccount: AccountRuntimeResolver,
): Promise<boolean> {
  const allowlist = parseAccountAllowlist(allowlistCsv);
  if (allowlist.size === 0) return false;
  if (allowlist.has(accountId.toLowerCase())) return true;
  try {
    const runtime = await resolveAccount(c);
    const account = await runtime.accounts.requireAccount(accountId);
    if (!account) return false;
    for (const identity of account.identities) {
      if (allowlist.has(identity.subject.toLowerCase())) return true;
      if (
        identity.displayName &&
        allowlist.has(identity.displayName.toLowerCase())
      ) {
        return true;
      }
    }
  } catch {
    // Fail closed if account lookup is unavailable
  }
  return false;
}
