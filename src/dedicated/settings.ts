import { AccountError } from "../account.ts";
import type { DedicatedV1ServerSettings } from "../dedicatedV1Modpack.ts";
import type { DedicatedV1Offer } from "./catalog.ts";
export {
  DEDICATED_V1_RESERVED_SUBDOMAINS,
  DEDICATED_V1_SUBDOMAIN_RE,
  sanitizeSubdomainCandidate,
  validateSubdomainLabel,
} from "../dedicatedV1Dns.ts";

export const MAX_CONSOLE_TAIL_LINES = 120;
export const MAX_CONSOLE_LINE_LENGTH = 500;
export const MAX_PENDING_COMMANDS = 20;
export const MAX_COMMAND_LENGTH = 500;
export const MAX_LEAN_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_IDLE_AUTO_STOP_MINUTES = 20;
export const LEASE_RENEWAL_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes
export const LEASE_RENEWAL_INCREMENT_SECONDS = 3600; // +1 hour
export const DEFAULT_GRACE_PERIOD_MINUTES = 20;
export const MAX_GRACE_PERIOD_MINUTES = 30;
export const DEFAULT_GRACE_MAX_DEBT_MINOR = 50; // $0.50
export const DEFAULT_PAST_DUE_RECLAIM_DAYS = 14;
export const DEFAULT_PAST_DUE_RECLAIM_MS = DEFAULT_PAST_DUE_RECLAIM_DAYS *
  24 * 60 * 60 * 1000;

export function resolveGracePeriodMs(raw?: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_GRACE_PERIOD_MINUTES * 60 * 1000;
  if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_GRACE_PERIOD_MINUTES * 60 * 1000;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_GRACE_PERIOD_MINUTES * 60 * 1000;
  }
  return Math.min(parsed, MAX_GRACE_PERIOD_MINUTES) * 60 * 1000;
}

export function resolveGraceMaxDebtMinor(raw?: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_GRACE_MAX_DEBT_MINOR;
  if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_GRACE_MAX_DEBT_MINOR;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_GRACE_MAX_DEBT_MINOR;
  }
  return parsed;
}

export function sanitizeConsoleLine(raw: string): string {
  // deno-lint-ignore no-control-regex
  const cleaned = raw.replace(/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trimEnd();
  return cleaned.length > MAX_CONSOLE_LINE_LENGTH
    ? cleaned.slice(0, MAX_CONSOLE_LINE_LENGTH)
    : cleaned;
}

export function appendConsoleTail(
  existing: string[] | undefined,
  incoming: readonly string[],
): string[] {
  const next = existing ? [...existing] : [];
  for (const line of incoming) {
    if (typeof line !== "string") continue;
    next.push(sanitizeConsoleLine(line));
  }
  if (next.length > MAX_CONSOLE_TAIL_LINES) {
    return next.slice(next.length - MAX_CONSOLE_TAIL_LINES);
  }
  return next;
}

export const FAILED_START_WINDOW_MS = 60 * 60_000;
export const MAX_FAILED_STARTS_PER_WINDOW = 3;
export const MAX_RECENT_PRE_READY_FAILURES = 10;
export const PRE_READY_FAILURE_RETENTION_MS = 24 * 60 * 60_000;
export const WORLD_DOWNLOAD_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_WORLD_DOWNLOADS_PER_DAY = 3;
export const WORLD_UPLOAD_WINDOW_MS = 60 * 60_000;
export const MAX_WORLD_UPLOADS_PER_WINDOW = 10;

export const DEDICATED_V1_TIER_LIMITS: Record<
  "camp" | "lodge" | "village",
  { maxViewDistance: number; maxPlayers: number }
> = {
  camp: { maxViewDistance: 10, maxPlayers: 10 },
  lodge: { maxViewDistance: 12, maxPlayers: 20 },
  village: { maxViewDistance: 16, maxPlayers: 40 },
};

export function tierLimitsForOffer(offer?: DedicatedV1Offer): {
  maxViewDistance: number;
  maxPlayers: number;
} {
  const tier = offer?.tier ??
    (offer && offer.memoryGiB >= 16
      ? "village"
      : offer && offer.memoryGiB >= 8
      ? "lodge"
      : "camp");
  return DEDICATED_V1_TIER_LIMITS[tier];
}

export function pruneRecentIsoTimestamps(
  timestamps: readonly string[] | undefined,
  nowMs: number,
  windowMs: number,
  maxKeep?: number,
): string[] {
  const pruned = (timestamps ?? []).filter((ts) => {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) && nowMs - ms < windowMs;
  });
  return maxKeep !== undefined && pruned.length > maxKeep
    ? pruned.slice(-maxKeep)
    : pruned;
}

export function sanitizeServerSettings(
  input: Partial<DedicatedV1ServerSettings>,
  offer?: DedicatedV1Offer,
): DedicatedV1ServerSettings {
  const limits = tierLimitsForOffer(offer);
  const out: DedicatedV1ServerSettings = {};
  if (typeof input.onlineMode === "boolean") {
    out.onlineMode = input.onlineMode;
  }
  if (typeof input.motd === "string") {
    const trimmed = input.motd.replace(/[\r\n]/g, " ").trim();
    if (trimmed.length > 0) {
      out.motd = trimmed.slice(0, 120);
    }
  }
  if (input.maxPlayers !== undefined) {
    if (
      typeof input.maxPlayers !== "number" ||
      !Number.isSafeInteger(input.maxPlayers) ||
      input.maxPlayers < 1 ||
      input.maxPlayers > limits.maxPlayers
    ) {
      throw new AccountError(422, "invalid_server_settings");
    }
    out.maxPlayers = input.maxPlayers;
  }
  if (input.viewDistance !== undefined) {
    if (
      typeof input.viewDistance !== "number" ||
      !Number.isSafeInteger(input.viewDistance) ||
      input.viewDistance < 2 ||
      input.viewDistance > limits.maxViewDistance
    ) {
      throw new AccountError(422, "invalid_server_settings");
    }
    out.viewDistance = input.viewDistance;
  }
  if (input.difficulty !== undefined) {
    if (
      input.difficulty !== "peaceful" &&
      input.difficulty !== "easy" &&
      input.difficulty !== "normal" &&
      input.difficulty !== "hard"
    ) {
      throw new AccountError(422, "invalid_server_settings");
    }
    out.difficulty = input.difficulty;
  }
  if (input.gamemode !== undefined) {
    if (
      input.gamemode !== "survival" &&
      input.gamemode !== "creative" &&
      input.gamemode !== "adventure" &&
      input.gamemode !== "spectator"
    ) {
      throw new AccountError(422, "invalid_server_settings");
    }
    out.gamemode = input.gamemode;
  }
  if (typeof input.pvp === "boolean") {
    out.pvp = input.pvp;
  }
  if (typeof input.whitelistEnabled === "boolean") {
    out.whitelistEnabled = input.whitelistEnabled;
  }
  return out;
}

export const MAX_DIAGNOSTIC_CRASH_REPORTS = 5;
export const MAX_DIAGNOSTIC_CRASH_REPORT_BYTES = 24 * 1024;
export const MAX_DIAGNOSTIC_HS_ERR_BYTES = 16 * 1024;
export const MAX_DIAGNOSTIC_LOG_LINES = 200;
export const MAX_DIAGNOSTIC_MOD_ENTRIES = 300;
export const MAX_DIAGNOSTIC_MOD_NAME_LENGTH = 200;

export interface DedicatedV1DiagnosticFile {
  name: string;
  sizeBytes?: number;
  updatedAt?: string;
  content: string;
  truncated?: boolean;
}

export interface DedicatedV1DiagnosticsSnapshot {
  allocationId: string;
  capturedAt: string;
  stage?: string;
  reason?: string;
  lastError?: string;
  stopReason?: string;
  exitCode?: number;
  signal?: string;
  oomKilled?: boolean;
  consoleTail: string[];
  latestLogTail?: string[];
  debugLogTail?: string[];
  crashReports: DedicatedV1DiagnosticFile[];
  hsErrLog?: DedicatedV1DiagnosticFile;
  mods?: string[];
}

export function sanitizeDiagnosticFilename(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  if (
    trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") ||
    // deno-lint-ignore no-control-regex
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function truncateUtf8(text: string, maxBytes: number): {
  content: string;
  truncated: boolean;
} {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return { content: text, truncated: false };
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    content: decoder.decode(bytes.subarray(0, maxBytes)),
    truncated: true,
  };
}

export function sanitizeDiagnosticFile(
  raw: unknown,
  maxBytes: number,
): DedicatedV1DiagnosticFile | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const name = sanitizeDiagnosticFilename(rec.name);
  if (!name || typeof rec.content !== "string") return undefined;
  const { content, truncated } = truncateUtf8(rec.content, maxBytes);
  const out: DedicatedV1DiagnosticFile = {
    name,
    content,
  };
  if (
    typeof rec.sizeBytes === "number" &&
    Number.isSafeInteger(rec.sizeBytes) &&
    rec.sizeBytes >= 0
  ) {
    out.sizeBytes = rec.sizeBytes;
  }
  if (typeof rec.updatedAt === "string" && rec.updatedAt.trim().length > 0) {
    out.updatedAt = rec.updatedAt.trim().slice(0, 64);
  }
  if (truncated || rec.truncated === true) {
    out.truncated = true;
  }
  return out;
}

export function sanitizeDiagnosticLogTail(
  raw: unknown,
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const lines: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    lines.push(sanitizeConsoleLine(entry));
  }
  if (lines.length > MAX_DIAGNOSTIC_LOG_LINES) {
    return lines.slice(lines.length - MAX_DIAGNOSTIC_LOG_LINES);
  }
  return lines;
}

export function sanitizeDiagnosticMods(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    const name = sanitizeDiagnosticFilename(entry);
    if (!name) continue;
    out.push(name.slice(0, MAX_DIAGNOSTIC_MOD_NAME_LENGTH));
    if (out.length >= MAX_DIAGNOSTIC_MOD_ENTRIES) break;
  }
  return out;
}

export function sanitizeDiagnosticsInput(
  raw: unknown,
  fallback: {
    allocationId: string;
    capturedAt: string;
    stage?: string;
    reason?: string;
    lastError?: string;
    stopReason?: string;
    consoleTail?: readonly string[];
  },
): DedicatedV1DiagnosticsSnapshot {
  const rec = (raw && typeof raw === "object" && !Array.isArray(raw))
    ? raw as Record<string, unknown>
    : {};

  const capturedAt = typeof rec.capturedAt === "string" &&
      rec.capturedAt.trim().length > 0
    ? rec.capturedAt.trim().slice(0, 64)
    : fallback.capturedAt;

  const crashReports: DedicatedV1DiagnosticFile[] = [];
  if (Array.isArray(rec.crashReports)) {
    for (const item of rec.crashReports) {
      if (crashReports.length >= MAX_DIAGNOSTIC_CRASH_REPORTS) break;
      const sanitized = sanitizeDiagnosticFile(
        item,
        MAX_DIAGNOSTIC_CRASH_REPORT_BYTES,
      );
      if (sanitized) crashReports.push(sanitized);
    }
  }

  const hsErrLog = sanitizeDiagnosticFile(
    rec.hsErrLog,
    MAX_DIAGNOSTIC_HS_ERR_BYTES,
  );
  const latestLogTail = sanitizeDiagnosticLogTail(rec.latestLogTail);
  const debugLogTail = sanitizeDiagnosticLogTail(rec.debugLogTail);
  const mods = sanitizeDiagnosticMods(rec.mods);

  const consoleTail = Array.isArray(fallback.consoleTail)
    ? appendConsoleTail(undefined, fallback.consoleTail)
    : [];

  const exitCode = typeof rec.exitCode === "number" &&
      Number.isSafeInteger(rec.exitCode)
    ? rec.exitCode
    : undefined;
  const signal = typeof rec.signal === "string" && rec.signal.trim().length > 0
    ? sanitizeConsoleLine(rec.signal.trim()).slice(0, 64)
    : undefined;
  const oomKilled = rec.oomKilled === true || exitCode === 137 ||
    signal?.toLowerCase() === "killed" || signal?.toUpperCase() === "SIGKILL";

  const reason = typeof rec.reason === "string" && rec.reason.trim().length > 0
    ? sanitizeConsoleLine(rec.reason.trim()).slice(0, 64)
    : fallback.reason;

  return {
    allocationId: fallback.allocationId,
    capturedAt,
    ...(fallback.stage ? { stage: fallback.stage } : {}),
    ...(reason ? { reason } : {}),
    ...(fallback.lastError ? { lastError: fallback.lastError } : {}),
    ...(fallback.stopReason ? { stopReason: fallback.stopReason } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal ? { signal } : {}),
    ...(oomKilled ? { oomKilled: true } : {}),
    consoleTail,
    ...(latestLogTail !== undefined ? { latestLogTail } : {}),
    ...(debugLogTail !== undefined ? { debugLogTail } : {}),
    crashReports,
    ...(hsErrLog ? { hsErrLog } : {}),
    ...(mods !== undefined ? { mods } : {}),
  };
}
