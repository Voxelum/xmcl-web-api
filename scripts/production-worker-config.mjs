import { readFileSync } from "node:fs";
import { stdin, stdout } from "node:process";

const REQUIRED_WAFFO_SETTINGS = [
  "WAFFO_STORE_ID",
  "WAFFO_ENVIRONMENT",
];
const OPTIONAL_WAFFO_SETTINGS = ["WAFFO_PRODUCT_ID"];
const PRODUCTION_DATABASE_NAME = "coturn";
const SUPPORTED_ENVIRONMENTS = new Set(["production", "staging"]);

export const REQUIRED_DATABASE_BINDINGS = [
  "MONGO_CONNECION_STRING",
  "MONGODB_NAME",
];

const discord = ["XMCL_DISCORD_CLIENT_ID", "XMCL_DISCORD_CLIENT_SECRET"];

export const REQUIRED_API_BINDINGS = [
  ...REQUIRED_DATABASE_BINDINGS,
  "XMCL_MULTIPLAYER_TICKET_SECRET",
  "XMCL_SESSION_SECRET_PRIMARY",
  "BILLING_CURRENCY",
  "BILLING_RATES_JSON",
  "WAFFO_MERCHANT_ID",
  "WAFFO_PRIVATE_KEY",
  ...REQUIRED_WAFFO_SETTINGS,
];

export const REQUIRED_AI_BINDINGS = [
  ...REQUIRED_DATABASE_BINDINGS,
  "XMCL_SESSION_SECRET_PRIMARY",
];

export const REQUIRED_SIGNALING_BINDINGS = [
  ...REQUIRED_DATABASE_BINDINGS,
  "XMCL_TURN_CREDENTIAL_KEY",
  "CLOUDFLARE_ANALYTICS_API_TOKEN",
  "CLOUDFLARE_APP_ID",
  "XMCL_MULTIPLAYER_TICKET_SECRET",
  "XMCL_SESSION_SECRET_PRIMARY",
];

function requiredValue(environment, name) {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function normalizeTargetEnvironment(targetEnv = "production") {
  const normalized = targetEnv.trim();
  if (!SUPPORTED_ENVIRONMENTS.has(normalized)) {
    throw new Error(
      `Unsupported Worker target environment: ${targetEnv} (expected production or staging)`,
    );
  }
  return normalized;
}

export function workerDatabaseConfig(environment, targetEnv = "production") {
  const envName = normalizeTargetEnvironment(targetEnv);
  const databaseName = requiredValue(environment, "MONGODB_NAME");
  if (envName === "production") {
    if (databaseName !== PRODUCTION_DATABASE_NAME) {
      throw new Error(
        `production MONGODB_NAME must be ${PRODUCTION_DATABASE_NAME}`,
      );
    }
  } else {
    if (
      !databaseName.toLowerCase().includes("staging") ||
      databaseName.toLowerCase() === PRODUCTION_DATABASE_NAME
    ) {
      throw new Error(
        `staging MONGODB_NAME must include "staging" and never be ${PRODUCTION_DATABASE_NAME}`,
      );
    }
  }
  return { MONGODB_NAME: databaseName };
}

export function productionDatabaseConfig(environment) {
  return workerDatabaseConfig(environment, "production");
}

export function stagingDatabaseConfig(environment) {
  return workerDatabaseConfig(environment, "staging");
}

export function workerConfig(environment, targetEnv = "production") {
  const envName = normalizeTargetEnvironment(targetEnv);
  const database = workerDatabaseConfig(environment, envName);
  const currency = requiredValue(environment, "BILLING_CURRENCY");
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error("BILLING_CURRENCY must be an ISO-4217 currency code");
  }

  const ratesValue = requiredValue(environment, "BILLING_RATES_JSON");
  let rates;
  try {
    rates = JSON.parse(ratesValue);
  } catch {
    throw new Error("BILLING_RATES_JSON must be valid JSON");
  }
  if (!Array.isArray(rates)) {
    throw new Error("BILLING_RATES_JSON must be a JSON array");
  }

  const config = {
    ...database,
    BILLING_CURRENCY: currency,
    BILLING_RATES_JSON: JSON.stringify(rates),
  };
  const allWaffoSettings = [
    ...REQUIRED_WAFFO_SETTINGS,
    ...OPTIONAL_WAFFO_SETTINGS,
  ];
  const configuredWaffoSettings = allWaffoSettings.filter((name) =>
    environment[name]?.trim()
  );
  if (configuredWaffoSettings.length !== 0) {
    const missing = REQUIRED_WAFFO_SETTINGS.filter((name) =>
      !environment[name]?.trim()
    );
    if (missing.length > 0) {
      throw new Error(
        `Waffo ${envName} configuration is incomplete; missing ${
          missing.join(", ")
        }`,
      );
    }
    const waffoEnvironment = environment.WAFFO_ENVIRONMENT.trim();
    if (waffoEnvironment !== "test" && waffoEnvironment !== "prod") {
      throw new Error("WAFFO_ENVIRONMENT must be test or prod");
    }
    if (envName === "staging" && waffoEnvironment !== "test") {
      throw new Error("staging WAFFO_ENVIRONMENT must be test");
    }
    if (envName === "production" && waffoEnvironment !== "prod") {
      throw new Error("production WAFFO_ENVIRONMENT must be prod");
    }
    for (const name of REQUIRED_WAFFO_SETTINGS) {
      config[name] = environment[name].trim();
    }
    for (const name of OPTIONAL_WAFFO_SETTINGS) {
      if (environment[name]?.trim()) config[name] = environment[name].trim();
    }
  }
  if (discord.some((name) => environment[name]?.trim())) {
    for (const name of discord) config[name] = requiredValue(environment, name);
  }
  // Environment-scoped API secrets. Never fall back to GITHUB_PAT or a deployment credential.
  for (const name of ["LATEST_GITHUB_TOKEN", "LATEST_WEBHOOK_SECRET"]) {
    const value = environment[name]?.trim();
    if (value) config[name] = value;
  }
  const githubPat = environment.GITHUB_PAT?.trim();
  if (githubPat) {
    config.GITHUB_PAT = githubPat;
  }
  const curseforgeKey = environment.CURSEFORGE_KEY?.trim();
  if (curseforgeKey) {
    config.CURSEFORGE_KEY = curseforgeKey;
  }
  const modrinthSecret = environment.MODRINTH_SECRET?.trim();
  if (modrinthSecret) {
    config.MODRINTH_SECRET = modrinthSecret;
  }
  return config;
}

export function productionWorkerConfig(environment) {
  return workerConfig(environment, "production");
}

export function stagingWorkerConfig(environment) {
  return workerConfig(environment, "staging");
}

export function validateApiBindingNames(bindings, targetEnv = "production") {
  validateWorkerBindingNames(bindings, "api", targetEnv);
}

export function validateWorkerBindingNames(bindings, surface, targetEnv) {
  const production = targetEnv !== undefined && normalizeTargetEnvironment(targetEnv) === "production";
  const requirements = {
    api: production ? [...REQUIRED_API_BINDINGS, ...discord] : REQUIRED_API_BINDINGS,
    "production-api": [...REQUIRED_API_BINDINGS, "MOT_V1_AZURE_BLOB_REGION_KEYS_JSON", ...(production ? discord : [])],
    ai: REQUIRED_AI_BINDINGS,
    signaling: REQUIRED_SIGNALING_BINDINGS,
  };
  const required = requirements[surface];
  if (!required) throw new Error(`Unknown Worker surface: ${surface}`);
  validateBindingNames(bindings, required, surface);
}

function validateBindingNames(bindings, required, surface) {
  const names = new Set(bindings.map((binding) => binding.name));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(
      `deployed ${surface} Worker is missing required bindings: ${
        missing.join(", ")
      }`,
    );
  }
}

/**
 * Verifies that `[env.staging]` sections in all three Wrangler configs remain
 * strictly isolated from production domains, D1 IDs, cross-script DO targets,
 * rate-limit namespaces, and queue consumers.
 */
export function validateWranglerStagingIsolation(configs) {
  const { api, ai, signaling } = configs;
  const extractStagingSection = (toml, surface) => {
    const start = toml.indexOf("[env.staging]");
    if (start === -1) {
      throw new Error(`${surface} wrangler.toml is missing [env.staging]`);
    }
    return toml.slice(start);
  };

  const apiStaging = extractStagingSection(api, "api");
  const aiStaging = extractStagingSection(ai, "ai");
  const signalingStaging = extractStagingSection(signaling, "signaling");

  const assertContains = (section, needle, message) => {
    if (!section.includes(needle)) throw new Error(message);
  };
  const assertNotContains = (section, needle, message) => {
    if (section.includes(needle)) throw new Error(message);
  };

  assertContains(
    apiStaging,
    'name = "xmcl-web-api-staging"',
    "api staging must use name xmcl-web-api-staging",
  );
  assertContains(
    apiStaging,
    'pattern = "api-staging.xmcl.app"',
    "api staging must bind api-staging.xmcl.app",
  );
  assertContains(
    apiStaging,
    'XMCL_DEPLOYMENT_ENVIRONMENT = "staging"',
    "api staging must set XMCL_DEPLOYMENT_ENVIRONMENT = staging",
  );
  assertNotContains(
    apiStaging,
    'pattern = "api.xmcl.app"',
    "api staging must not reference production domain api.xmcl.app",
  );
  assertNotContains(
    apiStaging,
    'queue = "xmcl-translation"',
    "api staging must not consume production xmcl-translation queue",
  );

  assertContains(
    aiStaging,
    'name = "xmcl-web-ai-staging"',
    "ai staging must use name xmcl-web-ai-staging",
  );
  assertContains(
    aiStaging,
    'pattern = "ai-staging.xmcl.app"',
    "ai staging must bind ai-staging.xmcl.app",
  );
  assertContains(
    aiStaging,
    'script_name = "xmcl-web-api-staging"',
    "ai staging DPOP_REPLAY must point to xmcl-web-api-staging",
  );
  assertNotContains(
    aiStaging,
    'script_name = "xmcl-web-api"',
    "ai staging must not reference production xmcl-web-api Durable Object",
  );
  assertNotContains(
    aiStaging,
    'pattern = "ai.xmcl.app"',
    "ai staging must not reference production domain ai.xmcl.app",
  );

  assertContains(
    signalingStaging,
    'name = "xmcl-web-signaling-staging"',
    "signaling staging must use name xmcl-web-signaling-staging",
  );
  assertContains(
    signalingStaging,
    'pattern = "signaling-staging.xmcl.app"',
    "signaling staging must bind signaling-staging.xmcl.app",
  );
  assertContains(
    signalingStaging,
    'script_name = "xmcl-web-api-staging"',
    "signaling staging DPOP_REPLAY must point to xmcl-web-api-staging",
  );
  assertNotContains(
    signalingStaging,
    'script_name = "xmcl-web-api"',
    "signaling staging must not reference production xmcl-web-api Durable Object",
  );
  assertNotContains(
    signalingStaging,
    'pattern = "signaling.xmcl.app"',
    "signaling staging must not reference production domain signaling.xmcl.app",
  );
  assertNotContains(
    signalingStaging,
    'namespace_id = "47001"',
    "signaling staging must not reuse production rate limit namespace 47001",
  );
}

async function readStdin() {
  let value = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) value += chunk;
  return value;
}

async function main() {
  if (process.argv.includes("--validate-wrangler-isolation")) {
    validateWranglerStagingIsolation({
      api: readFileSync("apps/api/wrangler.toml", "utf8"),
      ai: readFileSync("apps/ai/wrangler.toml", "utf8"),
      signaling: readFileSync("apps/signaling/wrangler.toml", "utf8"),
    });
    return;
  }
  if (process.argv.includes("--validate-bindings")) {
    const bindings = JSON.parse(await readStdin());
    if (!Array.isArray(bindings)) {
      throw new Error("Wrangler binding output must be a JSON array");
    }
    const surface = process.argv.find((value) => value.startsWith("--surface="))
      ?.slice("--surface=".length) ?? "api";
    validateWorkerBindingNames(bindings, surface, process.argv.find((arg) => arg.startsWith("--env="))?.slice(6) ?? "production");
    return;
  }
  const targetEnv = process.argv.find((value) => value.startsWith("--env="))
    ?.slice("--env=".length) ?? "production";
  const config = process.argv.includes("--database-only")
    ? workerDatabaseConfig(process.env, targetEnv)
    : workerConfig(process.env, targetEnv);
  stdout.write(`${JSON.stringify(config)}\n`);
}

if (process.argv[1]?.endsWith("production-worker-config.mjs")) {
  main().catch((error) => {
    console.error(`Worker configuration failed: ${error.message}`);
    process.exitCode = 1;
  });
}
