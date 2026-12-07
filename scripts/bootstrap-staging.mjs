import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const ACCOUNT_ID = "7af57e4bbecec7133ccf33d2b530b4b5";
const STAGING_API_HOST = "api-staging.xmcl.app";
const LEGACY_STAGING_SERVICE = "xmcl-web-api-shared-sgp-staging";
const STAGING_TRANSLATIONS_D1_NAME = "xmcl-translations-staging";
const ALLOWED_STAGING_SERVICES = new Set([
  "xmcl-web-api-staging",
  "xmcl-web-ai-staging",
  "xmcl-web-signaling-staging",
  LEGACY_STAGING_SERVICE,
]);

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function cfRequest(token, path, init = {}) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const detail = JSON.stringify(body.errors ?? body);
    throw new Error(`Cloudflare API ${init.method ?? "GET"} ${path} failed (${res.status}): ${detail}`);
  }
  return body.result;
}

/**
 * Ensures the isolated staging D1 database `xmcl-translations-staging` exists
 * and has the `0002_translations.sql` schema applied (idempotent). Never
 * touches any production D1 database.
 */
async function ensureStagingTranslationsD1(token) {
  const existing = await cfRequest(
    token,
    `/d1/database?name=${encodeURIComponent(STAGING_TRANSLATIONS_D1_NAME)}`,
  );
  let db = Array.isArray(existing)
    ? existing.find((item) => item.name === STAGING_TRANSLATIONS_D1_NAME)
    : undefined;

  if (!db) {
    console.log(`[bootstrap] Creating staging D1 database "${STAGING_TRANSLATIONS_D1_NAME}"...`);
    db = await cfRequest(token, "/d1/database", {
      method: "POST",
      body: JSON.stringify({ name: STAGING_TRANSLATIONS_D1_NAME }),
    });
    console.log(`[bootstrap] Created staging D1 database: name=${db.name} uuid=${db.uuid}`);
  } else {
    console.log(`[bootstrap] Reusing existing staging D1 database: name=${db.name} uuid=${db.uuid}`);
  }

  const migrationSql = readFileSync("apps/api/migrations/0002_translations.sql", "utf8");
  console.log(`[bootstrap] Applying apps/api/migrations/0002_translations.sql to ${db.name} (${db.uuid})...`);
  await cfRequest(token, `/d1/database/${encodeURIComponent(db.uuid)}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: migrationSql }),
  });

  // Verify table exists via sqlite_master
  const check = await cfRequest(
    token,
    `/d1/database/${encodeURIComponent(db.uuid)}/query`,
    {
      method: "POST",
      body: JSON.stringify({
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='translations';",
      }),
    },
  );
  const rows = check?.[0]?.results ?? [];
  if (!rows.some((row) => row.name === "translations")) {
    throw new Error(`Migration verification failed: translations table missing in ${db.uuid}`);
  }
  console.log(`[bootstrap] Verified translations table in ${db.name} (database_id=${db.uuid}).`);
  return db;
}

/**
 * Detaches `api-staging.xmcl.app` ONLY if it is currently attached to the
 * legacy staging Worker (`xmcl-web-api-shared-sgp-staging`). Refuses to touch
 * any production hostname or unexpected Worker service.
 */
async function detachLegacyApiStagingDomain(token) {
  const domains = await cfRequest(token, "/workers/domains");
  if (!Array.isArray(domains)) {
    throw new Error("Unexpected response from /workers/domains");
  }
  const match = domains.find((item) => item.hostname === STAGING_API_HOST);
  if (!match) {
    console.log(`[bootstrap] ${STAGING_API_HOST} is not currently bound to any Worker.`);
    return;
  }
  if (match.service === "xmcl-web-api-staging") {
    console.log(`[bootstrap] ${STAGING_API_HOST} is already bound to xmcl-web-api-staging.`);
    return;
  }
  if (match.service !== LEGACY_STAGING_SERVICE) {
    throw new Error(
      `Refusing to detach ${STAGING_API_HOST}: bound to unexpected service "${match.service}" (expected "${LEGACY_STAGING_SERVICE}")`,
    );
  }
  if (!ALLOWED_STAGING_SERVICES.has(match.service)) {
    throw new Error(`Refusing to touch non-staging service "${match.service}"`);
  }
  console.log(
    `[bootstrap] Detaching ${STAGING_API_HOST} (id=${match.id}) from legacy staging Worker ${match.service}...`,
  );
  await cfRequest(token, `/workers/domains/${encodeURIComponent(match.id)}`, {
    method: "DELETE",
  });
  console.log(`[bootstrap] Detached ${STAGING_API_HOST} from ${match.service}.`);
}

function wrangler(args, input) {
  const out = execFileSync("npx", ["wrangler", ...args], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return out;
}

function listSecretNames(configPath) {
  const raw = wrangler([
    "secret",
    "list",
    "--config",
    configPath,
    "--env",
    "staging",
  ]);
  const parsed = JSON.parse(raw);
  return new Set(parsed.map((item) => item.name));
}

function putSecretBulk(configPath, secretsObj) {
  const keys = Object.keys(secretsObj);
  if (keys.length === 0) return;
  console.log(
    `[bootstrap] Syncing ${keys.length} secret(s) to ${configPath} (--env staging): ${keys.join(", ")}`,
  );
  wrangler(
    ["secret", "bulk", "--config", configPath, "--env", "staging"],
    JSON.stringify(secretsObj),
  );
}

async function waitForDnsAndTls(hosts, maxAttempts = 20, intervalMs = 6000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let allReady = true;
    for (const host of hosts) {
      try {
        const res = await fetch(`https://${host}/`, { method: "HEAD" });
        if (res.status >= 500) {
          allReady = false;
        }
      } catch {
        allReady = false;
      }
    }
    if (allReady) {
      console.log(`[bootstrap] All staging domains reachable after attempt ${attempt}.`);
      return;
    }
    console.log(
      `[bootstrap] Waiting for Cloudflare Custom Domain DNS/TLS propagation (attempt ${attempt}/${maxAttempts})...`,
    );
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function main() {
  const token = requiredEnv("CLOUDFLARE_API_TOKEN");

  if (process.argv.includes("--ensure-translations-d1-only")) {
    const db = await ensureStagingTranslationsD1(token);
    console.log(`STAGING_TRANSLATIONS_D1_ID=${db.uuid}`);
    return;
  }

  const mongoUri = requiredEnv("MONGO_CONNECION_STRING");
  const mongoDbName = requiredEnv("MONGODB_NAME");
  if (!mongoDbName.toLowerCase().includes("staging") || mongoDbName.toLowerCase() === "coturn") {
    throw new Error(`Refusing bootstrap: MONGODB_NAME="${mongoDbName}" is not a staging database`);
  }
  const billingCurrency = requiredEnv("BILLING_CURRENCY");
  const billingRatesJson = requiredEnv("BILLING_RATES_JSON");
  const waffoEnvironment = requiredEnv("WAFFO_ENVIRONMENT");
  if (waffoEnvironment !== "test") {
    throw new Error(`Refusing bootstrap: WAFFO_ENVIRONMENT="${waffoEnvironment}" must be "test"`);
  }
  const waffoStoreId = requiredEnv("WAFFO_STORE_ID");
  const waffoProductId = process.env.WAFFO_PRODUCT_ID?.trim();

  // 0. Ensure isolated staging translations D1 exists with migration 0002 applied.
  await ensureStagingTranslationsD1(token);

  // 1. Detach api-staging.xmcl.app from legacy MOT staging Worker if needed.
  await detachLegacyApiStagingDomain(token);

  // 2. Deploy all 3 staging Workers (API first so DPOP_REPLAY DO exists).
  for (const [label, cfg] of [
    ["api", "apps/api/wrangler.toml"],
    ["ai", "apps/ai/wrangler.toml"],
    ["signaling", "apps/signaling/wrangler.toml"],
  ]) {
    console.log(`[bootstrap] Deploying ${label} staging Worker (${cfg})...`);
    const out = wrangler(["deploy", "--config", cfg, "--env", "staging"]);
    console.log(out.trim());
  }

  // 3. Read current secret names on each staging Worker so we preserve any
  //    already-configured staging secrets and generate fresh random keys if missing.
  const apiSecrets = listSecretNames("apps/api/wrangler.toml");
  const aiSecrets = listSecretNames("apps/ai/wrangler.toml");
  const signalingSecrets = listSecretNames("apps/signaling/wrangler.toml");

  const needSessionSecret =
    !apiSecrets.has("XMCL_SESSION_SECRET_PRIMARY") ||
    !aiSecrets.has("XMCL_SESSION_SECRET_PRIMARY") ||
    !signalingSecrets.has("XMCL_SESSION_SECRET_PRIMARY");
  const needTicketSecret =
    !apiSecrets.has("XMCL_MULTIPLAYER_TICKET_SECRET") ||
    !signalingSecrets.has("XMCL_MULTIPLAYER_TICKET_SECRET");

  const freshSessionSecret = needSessionSecret
    ? randomBytes(32).toString("hex")
    : undefined;
  const freshTicketSecret = needTicketSecret
    ? randomBytes(32).toString("hex")
    : undefined;

  const apiPayload = {
    MONGO_CONNECION_STRING: mongoUri,
    MONGODB_NAME: mongoDbName,
    BILLING_CURRENCY: billingCurrency,
    BILLING_RATES_JSON: billingRatesJson,
    WAFFO_ENVIRONMENT: waffoEnvironment,
    WAFFO_STORE_ID: waffoStoreId,
  };
  if (waffoProductId) apiPayload.WAFFO_PRODUCT_ID = waffoProductId;
  if (freshSessionSecret) apiPayload.XMCL_SESSION_SECRET_PRIMARY = freshSessionSecret;
  if (freshTicketSecret) apiPayload.XMCL_MULTIPLAYER_TICKET_SECRET = freshTicketSecret;

  const aiPayload = {
    MONGO_CONNECION_STRING: mongoUri,
    MONGODB_NAME: mongoDbName,
  };
  if (freshSessionSecret) aiPayload.XMCL_SESSION_SECRET_PRIMARY = freshSessionSecret;

  const signalingPayload = {
    MONGO_CONNECION_STRING: mongoUri,
    MONGODB_NAME: mongoDbName,
  };
  if (freshSessionSecret) signalingPayload.XMCL_SESSION_SECRET_PRIMARY = freshSessionSecret;
  if (freshTicketSecret) signalingPayload.XMCL_MULTIPLAYER_TICKET_SECRET = freshTicketSecret;

  putSecretBulk("apps/api/wrangler.toml", apiPayload);
  putSecretBulk("apps/ai/wrangler.toml", aiPayload);
  putSecretBulk("apps/signaling/wrangler.toml", signalingPayload);

  // 4. Report final secret inventory (names only, never values) per Worker.
  for (const [label, cfg] of [
    ["api", "apps/api/wrangler.toml"],
    ["ai", "apps/ai/wrangler.toml"],
    ["signaling", "apps/signaling/wrangler.toml"],
  ]) {
    const names = [...listSecretNames(cfg)].sort();
    console.log(`[bootstrap] ${label}-staging secrets present: ${names.join(", ")}`);
  }

  // 5. Wait briefly for Cloudflare Custom Domains DNS/TLS to finish provisioning.
  await waitForDnsAndTls([
    "api-staging.xmcl.app",
    "ai-staging.xmcl.app",
    "signaling-staging.xmcl.app",
  ]);
}

main().catch((error) => {
  console.error(`[bootstrap] Failed: ${error.message}`);
  process.exitCode = 1;
});
