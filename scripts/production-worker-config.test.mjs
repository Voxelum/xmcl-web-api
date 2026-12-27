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
  const bindings = [...REQUIRED_API_BINDINGS, "XMCL_DISCORD_CLIENT_ID", "XMCL_DISCORD_CLIENT_SECRET"].map((name) => ({ name }));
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

test("Discord sync is paired, API-only and required on deployed production", () => {
  const base = { MONGODB_NAME: "coturn", BILLING_CURRENCY: "USD", BILLING_RATES_JSON: "[]" };
  const pair = { XMCL_DISCORD_CLIENT_ID: "example", XMCL_DISCORD_CLIENT_SECRET: "fixture" };
  for (const key of Object.keys(pair)) {
    assert.throws(() => productionWorkerConfig({ ...base, ...pair, [key]: " " }), new RegExp(key));
  }
  assert.deepEqual(productionWorkerConfig({ ...base, ...pair }), { ...base, ...pair });
  assert.deepEqual(productionDatabaseConfig({ ...base, ...pair }), { MONGODB_NAME: "coturn" });
  const bindings = REQUIRED_API_BINDINGS.map((name) => ({ name }));
  validateApiBindingNames(bindings, "staging");
  assert.throws(() => validateApiBindingNames(bindings), /XMCL_DISCORD_CLIENT_ID/);
  const workflow = readFileSync(".github/workflows/main_xmcl-core-api.yml", "utf8");
  for (const env of ["production", "staging"]) {
    const step = workflow.split(`Synchronize API ${env} configuration`)[1].split("\n\n")[0];
    for (const key of Object.keys(pair)) assert.ok(step.includes(`${key}: \${{ secrets.${env.toUpperCase()}_${key} }}`));
    assert.ok(workflow.includes(`--surface=${env === "production" ? "production-api" : "api"} --env=${env}`));
  }
});

test("Latest secrets are optional, API-only and sourced only in the matching environment step", () => {
  const workflow = readFileSync(".github/workflows/main_xmcl-core-api.yml", "utf8");
  for (const key of ["LATEST_GITHUB_TOKEN", "LATEST_WEBHOOK_SECRET"]) {
    const line = `${key}: \${{ secrets.${key} }}`;
    assert.equal(workflow.split(line).length, 3);
    for (const staging of [false, true]) {
      const target = staging ? "staging" : "production";
      const base = { MONGODB_NAME: staging ? "coturn_staging" : "coturn", BILLING_CURRENCY: "USD", BILLING_RATES_JSON: "[]", GITHUB_PAT: "other", CLOUDFLARE_API_TOKEN: "deployment" };
      const api = staging ? stagingWorkerConfig : productionWorkerConfig;
      const database = staging ? stagingDatabaseConfig : productionDatabaseConfig;
      assert.ok(workflow.split(`Synchronize API ${target} configuration`)[1].split("\n\n")[0].includes(line));
      assert.equal(api({ ...base, [key]: "  fixture  " })[key], "fixture");
      assert.equal(database({ ...base, [key]: "fixture" })[key], undefined);
      assert.equal(key in api({ ...base, [key]: " " }), false);
      assert.equal(key in api(base), false);
    }
  }
});
