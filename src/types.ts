import type { Db } from "./db.ts";
import type { AccountRuntime } from "./accountRuntime.ts";
import type { XmclPrincipal } from "./session.ts";
import type { BillingService } from "./billing.ts";
import type { BillingRuntime } from "./billingRuntime.ts";
import type { WaffoService } from "./waffo.ts";
import type { XmclPlusService } from "./xmclPlus.ts";
import type { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import type { D1Database, DurableObjectNamespace } from "./cloudflare/types.ts";

export interface MicrosoftMinecraftProfile {
  id: string;
  name: string;
}

export interface MicrosoftProfile {
  id: string;
  userPrincipalName: string;
}

/** Per-request values shared between middleware and route handlers. */
export interface AppVariables {
  /** Lazily opens (and caches) the MongoDB connection for this isolate. */
  getDb: () => Promise<Db>;
  /** Keeps non-critical persistence alive after a Cloudflare response. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Set by the Minecraft auth middleware when a valid token is present. */
  minecraftProfile?: MicrosoftMinecraftProfile;
  /** Set by the Microsoft Graph auth middleware. */
  microsoftProfile?: MicrosoftProfile;
  /** ISO country code resolved by a platform geo middleware (Deno/Azure). */
  country?: string;
  /** Optional Account test/platform override; production builds it from DB + env. */
  accountRuntime?: AccountRuntime;
  xmclPrincipal?: XmclPrincipal;
  /** Billing dependencies are injected by platform composition; never browser supplied. */
  billingService?: BillingService;
  billingRuntime?: BillingRuntime;
  waffoService?: WaffoService;
  /** XMCL Plus subscription and allowance projection. */
  xmclPlusService?: XmclPlusService;
  /** Dedicated Rental v1 service (gated by MOT_V1_ENABLED). */
  dedicatedRentalV1?: DedicatedRentalV1Service;
}

export interface CloudflareAiBinding {
  run(
    model: string,
    input: Record<string, unknown>,
    options?: { returnRawResponse?: boolean },
  ): Promise<unknown>;
}

/**
 * Cloudflare resource bindings. Secret/text vars are read through hono/adapter
 * `env(c)` and typed in `AppConfig`, so they are intentionally loose here.
 */
export interface AppBindings {
  AI?: CloudflareAiBinding;
  MULTIPLAYER_ROOMS?: unknown;
  MULTIPLAYER_TELEMETRY_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  SHARED_PROFILES_DB?: D1Database;
  TRANSLATION_DB?: D1Database;
  TRANSLATION_CACHE?: unknown;
  DPOP_REPLAY?: DurableObjectNamespace;
  [key: string]: unknown;
}

export type AppEnv = {
  Bindings: AppBindings;
  Variables: AppVariables;
};
