import type { Context } from "hono";
import { env } from "hono/adapter";

/**
 * Strongly-typed view over the environment variables / secret bindings.
 *
 * `env(c)` (from hono/adapter) resolves values from the right place on every
 * runtime: `Deno.env` on Deno, `process.env` on Node/Azure, and the `c.env`
 * bindings on Cloudflare Workers. This replaces the direct `Deno.env.get(...)`
 * calls used by the original Oak service.
 */
export interface AppConfig {
  GITHUB_PAT?: string;
  RTC_SECRET?: string;
  /** 64-hex-character (or base64 32-byte) AES-GCM key; retain while issued credentials exist. */
  XMCL_TURN_CREDENTIAL_KEY?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_APP_ID?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ANALYTICS_API_TOKEN?: string;
  CURSEFORGE_KEY?: string;
  TURNS?: string;
  /** Explicit deployment environment guardrail (`staging` or `production`). */
  XMCL_DEPLOYMENT_ENVIRONMENT?: "staging" | "production";
  MONGO_CONNECION_STRING?: string;
  MONGODB_NAME?: string;
  /**
   * Base URL of the community content i18n repo served as raw files, laid out
   * as `<base>/<locale>/<id>.json`. Checked before the Mongo caches. Defaults
   * to the public `Voxelum/xmcl-community-content-i18n-extra` repo.
   */
  TRANSLATION_I18N_BASE?: string;
  /**
   * Full HTTPS Azure Table URL, including its SAS query, for translation
   * cache, access heat, and scheduled-refresh state.
   */
  AZURE_TRANSLATION_TABLE_URL?: string;
  /** Maximum translation entities processed by one scheduled invocation. */
  TRANSLATION_SCHEDULED_BATCH_LIMIT?: string;
  /**
   * Server-only JSON array of Agnes API keys used by the authenticated
   * OpenAI-compatible chat proxy.
   */
  AGNES_API_KEYS?: string;
  DEEPSEEK_API_KEYS?: string;
  DEEPSEEK_DEFAULT_MODEL?: string;
  /** Default number of free AI escalations per Dedicated billing period (default: 10). */
  AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD?: string;
  /** Default number of free AI escalations per Together Home (plus) billing period (default: 10, falls back to AI_DEDICATED_FREE_ESCALATIONS_PER_PERIOD). */
  AI_PLUS_FREE_ESCALATIONS_PER_PERIOD?: string;
  /** Maximum turns permitted inside a single AI escalation session (default: 60). */
  AI_ESCALATION_MAX_TURNS?: string;
  /** Pay-as-you-go DeepSeek overage rate in minor units per 100k weighted units (default: 5 = $0.05). */
  AI_DEEPSEEK_OVERAGE_MINOR_PER_100K_UNITS?: string;
  /** Optional flat minor-unit overage reference (default: 5). */
  AI_ESCALATION_OVERAGE_MINOR?: string;
  /** Default model when a chat-completions request omits `model`. */
  AGNES_DEFAULT_MODEL?: string;
  /** Cloudflare Workers AI model used by the chat-completions proxy (e.g. minimax/m4). */
  CLOUDFLARE_AI_DEFAULT_MODEL?: string;
  /** Optional Cloudflare API token for REST fallback when Workers AI binding is absent. */
  CLOUDFLARE_AI_API_TOKEN?: string;
  /**
   * Optional comma-separated list of account IDs or identity emails/displayNames
   * (e.g. `cijhn@hotmail.com`) for staging developer/admin access:
   * - grants unlimited AI access without a paid subscription;
   * - restricts real Cloudflare TURN credentials exclusively to listed accounts
   *   (preventing test-mode Waffo subscribers from consuming paid TURN).
   */
  XMCL_STAGING_ALLOWLIST_ACCOUNTS?: string;
  XMCL_SESSION_SECRET?: string;
  /** New signing key during a zero-downtime session-key rotation. */
  XMCL_SESSION_SECRET_PRIMARY?: string;
  XMCL_MULTIPLAYER_TICKET_SECRET?: string;
  XMCL_MICROSOFT_CLIENT_ID?: string;
  XMCL_MICROSOFT_CLIENT_SECRET?: string;
  XMCL_MODRINTH_CLIENT_ID?: string;
  XMCL_MODRINTH_CLIENT_SECRET?: string;
  /** Legacy complete Authorization value used by the launcher Modrinth exchange. */
  MODRINTH_SECRET?: string;
  XMCL_GOOGLE_CLIENT_ID?: string;
  XMCL_GOOGLE_CLIENT_SECRET?: string;
  XMCL_DISCORD_CLIENT_ID?: string;
  XMCL_DISCORD_CLIENT_SECRET?: string;
  /** ISO-4217 settlement currency for the durable billing ledger. Defaults to USD. */
  BILLING_CURRENCY?: string;
  /** JSON array of versioned CashRate records. Required before billing is composed. */
  BILLING_RATES_JSON?: string;
  /** Waffo merchant API key identity used only by server-side checkout calls. */
  WAFFO_MERCHANT_ID?: string;
  /** RSA private key paired with WAFFO_MERCHANT_ID. Never expose to clients. */
  WAFFO_PRIVATE_KEY?: string;
  /** Store that owns the configured top-up product and accepted webhooks. */
  WAFFO_STORE_ID?: string;
  /**
   * Optional one-time product override. Without it, the provider discovers the
   * unique active XMCL cash-top-up product in WAFFO_STORE_ID.
   */
  WAFFO_PRODUCT_ID?: string;
  /**
   * Optional Waffo Pancake subscription product ID for XMCL Together Home.
   * When omitted, the provider discovers the active subscription product
   * tagged with `xmclProductType: "together_home_subscription"`.
   */
  WAFFO_PLUS_SUBSCRIPTION_PRODUCT_ID?: string;
  /** Dedicated Rental v1 low-balance grace period in minutes (default: 20, clamped 0..30). */
  DEDICATED_GRACE_PERIOD_MINUTES?: string;
  /** Maximum unpaid grace debt in minor units (default: 50 = $0.50). */
  DEDICATED_GRACE_MAX_DEBT_MINOR?: string;
  /** Expected webhook mode. Required to keep test and production credits isolated. */
  WAFFO_ENVIRONMENT?: "test" | "prod";
  /** Optional redirect after the hosted Waffo checkout succeeds. */
  WAFFO_SUCCESS_URL?: string;
  /** Optional API override, primarily for controlled integration tests. */
  WAFFO_API_BASE_URL?: string;
  /** Optional explicit Waffo webhook key; otherwise the SDK's built-in keys are used. */
  WAFFO_WEBHOOK_PUBLIC_KEY?: string;
  /**
   * Optional comma-separated exact HTTPS callbacks for website OAuth.
   * Launcher loopback callbacks are code-owned and require no configuration.
   */
  XMCL_OAUTH_REDIRECT_URIS?: string;
  VULTR_API_TOKEN?: string;
  VULTR_SHARED_NODE_REGION_ID?: string;
  VULTR_SHARED_NODE_PLAN?: string;
  VULTR_SHARED_NODE_IMAGE_ID?: string;
  VULTR_SHARED_NODE_TOTAL_MEMORY_MIB?: string;
  VULTR_SHARED_NODE_TOTAL_SHARED_CPU?: string;
  VULTR_SHARED_NODE_TOTAL_WORKSPACE_GIB?: string;
  XMCL_SHARED_AGENT_RELEASE_URL?: string;
  XMCL_SHARED_AGENT_RELEASE_SHA256?: string;
  XMCL_SHARED_QUOTA_HELPER_RELEASE_URL?: string;
  XMCL_SHARED_QUOTA_HELPER_RELEASE_SHA256?: string;
  XMCL_CONTROL_PLANE_URL?: string;
  XMCL_VULTR_OBJECT_STORAGE_ENDPOINT?: string;
  XMCL_VULTR_OBJECT_STORAGE_REGION?: string;
  XMCL_VULTR_OBJECT_STORAGE_BUCKET?: string;
  /** Server-only Worker secret used solely for S3 SigV4 pre-signing. */
  XMCL_VULTR_OBJECT_STORAGE_ACCESS_KEY?: string;
  /** Server-only Worker secret used solely for S3 SigV4 pre-signing. */
  XMCL_VULTR_OBJECT_STORAGE_SECRET_KEY?: string;
  XMCL_SHARED_NODE_CONTAINER_IMAGE?: string;
  XMCL_WORKSPACE_ROOT?: string;
  XMCL_RCON_STOP_TIMEOUT_SECONDS?: string;
  XMCL_XFS_PROJECT_BASE?: string;
  VULTR_SHARED_NODE_BLOCK_STORAGE_GIB?: string;
  VULTR_SHARED_NODE_BLOCK_STORAGE_TYPE?: string;
  VULTR_SHARED_NODE_FIREWALL_GROUP_ID?: string;
  XMCL_SHARED_NODE_INGRESS_PORT_MIN?: string;
  XMCL_SHARED_NODE_INGRESS_PORT_MAX?: string;
  /**
   * Azure-only fixed compiler worker endpoint. It must be the exact HTTPS
   * `/v1/compiler-jobs` URL; it is never accepted from a deployment request.
   */
  XMCL_SHARED_COMPILER_ENDPOINT?: string;
  /** Server-to-compiler HMAC workload identity key id. */
  XMCL_SHARED_COMPILER_KEY_ID?: string;
  /** Server-to-compiler HMAC workload identity secret (at least 32 UTF-8 bytes). */
  XMCL_SHARED_COMPILER_HMAC_SECRET?: string;
  /** Bounded Azure-to-compiler POST lifetime in milliseconds (1000–300000). */
  XMCL_SHARED_COMPILER_TIMEOUT_MS?: string;
  /**
   * Immutable reviewed compiler image reference, pinned to the approved GHCR
   * digest. Its presence is an explicit operator acknowledgement of review.
   */
  XMCL_SHARED_COMPILER_REVIEWED_IMAGE?: string;
  /** Version of the server-side Minecraft/EULA terms acceptance policy. */
  XMCL_SHARED_RUNTIME_TERMS_VERSION?: string;
  /** Feature flag gating Dedicated Rental v1 routes (enabled on staging, off in production). */
  MOT_V1_ENABLED?: string;
  /** Explicit default/override compute provider (`"azure-aci"` | `"lightnode"`). */
  MOT_V1_COMPUTE_PROVIDER?: string;
  MOT_V1_AZURE_SUBSCRIPTION_ID?: string;
  MOT_V1_AZURE_TENANT_ID?: string;
  MOT_V1_AZURE_RESOURCE_GROUP?: string;
  MOT_V1_AZURE_CLIENT_ID?: string;
  MOT_V1_AZURE_CLIENT_SECRET?: string;
  MOT_V1_AZURE_ACCESS_TOKEN?: string;
  MOT_V1_AZURE_CONTAINER_IMAGE?: string;
  MOT_V1_AZURE_ACR_SERVER?: string;
  MOT_V1_AZURE_ACR_USERNAME?: string;
  MOT_V1_AZURE_ACR_PASSWORD?: string;
  MOT_V1_AZURE_REGION_MAP_JSON?: string;
  LIGHTNODE_API_TOKEN?: string;
  XMCL_AZURE_BLOB_ENDPOINT?: string;
  XMCL_AZURE_BLOB_CONTAINER?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_NAME?: string;
  XMCL_AZURE_STORAGE_ACCOUNT_KEY?: string;
  MOT_V1_AZURE_BLOB_REGIONS_JSON?: string;
  MOT_V1_AZURE_BLOB_REGION_KEYS_JSON?: string;
  MOT_V1_BLOB_PREFIX?: string;
  MOT_V1_SSH_PRIVATE_KEY?: string;
  MOT_V1_SSH_PRIVATE_KEY_B64?: string;
  MOT_V1_LIGHTNODE_IMAGE_UUID?: string;
  MOT_V1_LIGHTNODE_FIREWALL_UUID?: string;
  MOT_V1_LIGHTNODE_SSH_KEY_UUID?: string;
  MOT_V1_LIGHTNODE_REGION_PROFILES_JSON?: string;
  MOT_V1_OFFERS_OVERRIDE_JSON?: string;
  MOT_V1_AGENT_BLOB_KEY?: string;
  MOT_V1_AGENT_SHA256?: string;
  MOT_V1_SERVER_JAR_URL?: string;
  MOT_V1_SERVER_JAR_SHA256?: string;
  MOT_V1_CONTROL_PLANE_URL?: string;
  MOT_V1_DNS_BASE_DOMAIN?: string;
  CLOUDFLARE_DNS_API_TOKEN?: string;
  CLOUDFLARE_DNS_ZONE_ID?: string;
}

export function getConfig(c: Context): AppConfig {
  return env<Record<string, string | undefined>>(c) as AppConfig;
}
