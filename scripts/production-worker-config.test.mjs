import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  productionDatabaseConfig,
  productionWorkerConfig,
  REQUIRED_AI_BINDINGS,
  REQUIRED_API_BINDINGS,
  REQUIRED_SIGNALING_BINDINGS,
  stagingDatabaseConfig,
  stagingWorkerConfig,
  validateApiBindingNames,
  validateWorkerBindingNames,
  validateWranglerStagingIsolation,
} from "./production-worker-config.mjs";

test("normalizes required billing configuration", () => {
  assert.deepEqual(
    productionWorkerConfig({
      MONGODB_NAME: "coturn",
      BILLING_CURRENCY: "USD",
      BILLING_RATES_JSON: " [ ] ",
    }),
    {
      MONGODB_NAME: "coturn",
      BILLING_CURRENCY: "USD",
      BILLING_RATES_JSON: "[]",
    },
  );
});

test("requires the production database for every production Worker", () => {
  assert.deepEqual(
    productionDatabaseConfig({ MONGODB_NAME: " coturn " }),
    { MONGODB_NAME: "coturn" },
  );
  assert.throws(
    () => productionDatabaseConfig({}),
    /MONGODB_NAME is required/,
  );
  assert.throws(
    () => productionDatabaseConfig({ MONGODB_NAME: "coturn_staging" }),
    /must be coturn/,
  );
});

test("enforces staging database and Waffo test isolation", () => {
  assert.deepEqual(
    stagingDatabaseConfig({ MONGODB_NAME: " coturn_staging " }),
    { MONGODB_NAME: "coturn_staging" },
  );
  assert.throws(
    () => stagingDatabaseConfig({ MONGODB_NAME: "coturn" }),
    /must include "staging"/,
  );
  assert.throws(
    () =>
      stagingWorkerConfig({
        MONGODB_NAME: "coturn_staging",
        BILLING_CURRENCY: "USD",
        BILLING_RATES_JSON: "[]",
        WAFFO_STORE_ID: "store",
        WAFFO_ENVIRONMENT: "prod",
      }),
    /staging WAFFO_ENVIRONMENT must be test/,
  );
  assert.deepEqual(
    stagingWorkerConfig({
      MONGODB_NAME: "coturn_staging",
      BILLING_CURRENCY: "USD",
      BILLING_RATES_JSON: "[]",
      WAFFO_STORE_ID: "store",
      WAFFO_ENVIRONMENT: "test",
      GITHUB_PAT: " ghp_staging_token ",
      CURSEFORGE_KEY: " cf_staging_key ",
      MODRINTH_SECRET: " mrp_staging_secret ",
    }),
    {
      MONGODB_NAME: "coturn_staging",
      BILLING_CURRENCY: "USD",
      BILLING_RATES_JSON: "[]",
      WAFFO_STORE_ID: "store",
      WAFFO_ENVIRONMENT: "test",
      GITHUB_PAT: "ghp_staging_token",
      CURSEFORGE_KEY: "cf_staging_key",
      MODRINTH_SECRET: "mrp_staging_secret",
    },
  );
});

test("rejects missing or malformed billing configuration", () => {
  assert.throws(
    () =>
      productionWorkerConfig({
        MONGODB_NAME: "coturn",
        BILLING_RATES_JSON: "[]",
      }),
    /BILLING_CURRENCY is required/,
  );
  assert.throws(
    () =>
      productionWorkerConfig({
        MONGODB_NAME: "coturn",
        BILLING_CURRENCY: "usd",
        BILLING_RATES_JSON: "[]",
      }),
    /ISO-4217/,
  );
  assert.throws(
    () =>
      productionWorkerConfig({
        MONGODB_NAME: "coturn",
        BILLING_CURRENCY: "USD",
        BILLING_RATES_JSON: "{}",
      }),
    /must be a JSON array/,
  );
});

test("requires the Waffo store and prod environment together in production", () => {
  const billing = {
    MONGODB_NAME: "coturn",
    BILLING_CURRENCY: "USD",
    BILLING_RATES_JSON: "[]",
  };
  assert.throws(
    () =>
      productionWorkerConfig({
        ...billing,
        WAFFO_STORE_ID: "store",
      }),
    /WAFFO_ENVIRONMENT/,
  );
  assert.throws(
    () =>
      productionWorkerConfig({
        ...billing,
        WAFFO_STORE_ID: "store",
        WAFFO_ENVIRONMENT: "test",
      }),
    /production WAFFO_ENVIRONMENT must be prod/,
  );
  assert.deepEqual(
    productionWorkerConfig({
      ...billing,
      WAFFO_STORE_ID: "store",
      WAFFO_ENVIRONMENT: "prod",
    }),
    {
      ...billing,
      WAFFO_STORE_ID: "store",
      WAFFO_ENVIRONMENT: "prod",
    },
  );
  assert.deepEqual(
    productionWorkerConfig({
      ...billing,
      WAFFO_STORE_ID: "store",
      WAFFO_PRODUCT_ID: "product",
      WAFFO_ENVIRONMENT: "prod",
    }),
    {
      ...billing,
      WAFFO_STORE_ID: "store",
      WAFFO_PRODUCT_ID: "product",
      WAFFO_ENVIRONMENT: "prod",
    },
  );
});

test("verifies required bindings after synchronization", () => {
  const bindings = REQUIRED_API_BINDINGS.map((name) => ({ name }));
  assert.doesNotThrow(() => validateApiBindingNames(bindings));
  assert.throws(
    () => validateApiBindingNames(bindings.slice(1)),
    /MONGO_CONNECION_STRING/,
  );

  assert.doesNotThrow(() =>
    validateWorkerBindingNames(
      REQUIRED_AI_BINDINGS.map((name) => ({ name })),
      "ai",
    )
  );
  assert.doesNotThrow(() =>
    validateWorkerBindingNames(
      REQUIRED_SIGNALING_BINDINGS.map((name) => ({ name })),
      "signaling",
    )
  );
  assert.throws(
    () =>
      validateWorkerBindingNames(
        REQUIRED_SIGNALING_BINDINGS
          .filter((name) => name !== "CLOUDFLARE_ANALYTICS_API_TOKEN")
          .map((name) => ({ name })),
        "signaling",
      ),
    /CLOUDFLARE_ANALYTICS_API_TOKEN/,
  );
});

test("repo wrangler configs keep staging strictly isolated from production", () => {
  const configs = {
    api: readFileSync("apps/api/wrangler.toml", "utf8"),
    ai: readFileSync("apps/ai/wrangler.toml", "utf8"),
    signaling: readFileSync("apps/signaling/wrangler.toml", "utf8"),
  };
  assert.doesNotThrow(() => validateWranglerStagingIsolation(configs));
  assert.throws(
    () =>
      validateWranglerStagingIsolation({
        ...configs,
        ai: configs.ai.replace(
          'script_name = "xmcl-web-api-staging"',
          'script_name = "xmcl-web-api"',
        ),
      }),
    /DPOP_REPLAY must point to xmcl-web-api-staging/,
  );
  assert.throws(
    () =>
      validateWranglerStagingIsolation({
        ...configs,
        api: `${configs.api}\nqueue = "xmcl-translation"\n`,
      }),
    /production xmcl-translation queue/,
  );
});

test("signaling requires the persistent TURN credential encryption binding", () => {
  assert.throws(() => validateWorkerBindingNames(
    REQUIRED_SIGNALING_BINDINGS.filter((name) => name !== "XMCL_TURN_CREDENTIAL_KEY").map((name) => ({ name })),
    "signaling",
  ), /XMCL_TURN_CREDENTIAL_KEY/);
});
