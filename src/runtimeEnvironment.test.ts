import assert from "node:assert/strict";
import {
  enforceConfiguredRuntimeEnvironment,
  runtimeEnvironmentError,
} from "./runtimeEnvironment.ts";

Deno.test("runtimeEnvironmentError enforces staging isolation", () => {
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
        MONGODB_NAME: "coturn_staging",
        WAFFO_ENVIRONMENT: "test",
        XMCL_OAUTH_REDIRECT_URIS:
          "https://staging.xmcl.app/oauth/callback,https://xmcl-page-staging.pages.dev/oauth/callback",
      },
      "staging",
    ),
    undefined,
  );
  // AI and signaling Workers do not configure WAFFO_ENVIRONMENT
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
        MONGODB_NAME: "coturn_staging",
      },
      "staging",
    ),
    undefined,
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
        MONGODB_NAME: "coturn",
        WAFFO_ENVIRONMENT: "test",
      },
      "staging",
    ),
    "staging_database_required",
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
        MONGODB_NAME: "coturn_staging",
        WAFFO_ENVIRONMENT: "prod",
      },
      "staging",
    ),
    "staging_payment_environment_required",
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
      },
      "staging",
    ),
    "mongodb_name_required",
  );
});

Deno.test("runtimeEnvironmentError enforces production isolation", () => {
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "production",
        MONGODB_NAME: "coturn",
        WAFFO_ENVIRONMENT: "prod",
      },
      "production",
    ),
    undefined,
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "production",
        MONGODB_NAME: "coturn_staging",
        WAFFO_ENVIRONMENT: "prod",
      },
      "production",
    ),
    "production_database_required",
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "production",
        MONGODB_NAME: "coturn",
        WAFFO_ENVIRONMENT: "test",
      },
      "production",
    ),
    "production_payment_environment_required",
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "production",
        MONGODB_NAME: "coturn",
        WAFFO_ENVIRONMENT: "prod",
        XMCL_OAUTH_REDIRECT_URIS: "https://staging.xmcl.app/oauth/callback",
      },
      "production",
    ),
    "production_oauth_redirect_required",
  );
  assert.equal(
    runtimeEnvironmentError(
      {
        XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
        MONGODB_NAME: "coturn",
      },
      "production",
    ),
    "deployment_environment_mismatch",
  );
});

Deno.test("enforceConfiguredRuntimeEnvironment allows unset env and rejects invalid values", () => {
  assert.equal(enforceConfiguredRuntimeEnvironment({}), undefined);
  assert.equal(
    enforceConfiguredRuntimeEnvironment({
      XMCL_DEPLOYMENT_ENVIRONMENT: "preview" as "staging",
      MONGODB_NAME: "coturn_staging",
    }),
    "deployment_environment_mismatch",
  );
});
