import assert from "node:assert/strict";
import {
  createProductionApp,
  productionAppOptions,
} from "./productionComposition.ts";

Deno.test("production composition mounts active commercialization routes and omits legacy unmounted stacks", () => {
  const app = createProductionApp();
  const paths = app.routes.map((route) => route.path);
  assert.equal(paths.some((path) => path === "/v1/billing/balance"), true);
  assert.equal(
    paths.some((path) => path === "/v1/billing/waffo/orders"),
    false,
  );
  assert.equal(
    paths.some((path) => path.startsWith("/v1/shared-hosting")),
    false,
  );
  assert.equal(paths.includes("/v1/xmcl-plus/offer"), true);
  assert.equal(paths.some((path) => path.startsWith("/v1/ai")), false);
  assert.equal(paths.includes("/v1/chat/completions"), true);
  assert.equal(paths.some((path) => path.startsWith("/v1/modpack")), false);
  assert.equal(paths.some((path) => path.startsWith("/v1/sessions")), true);
  assert.equal(paths.includes("/v1/backup-storage-policy"), true);
});

Deno.test("production composition mounts Waffo routes with provider and store settings", () => {
  const config = {
    WAFFO_MERCHANT_ID: "merchant",
    WAFFO_PRIVATE_KEY: "private-key",
    WAFFO_STORE_ID: "store",
    WAFFO_ENVIRONMENT: "test" as const,
  };
  const paths = createProductionApp(undefined, config).routes.map((route) =>
    route.path
  );
  assert.equal(paths.includes("/v1/billing/waffo/orders"), true);
  assert.equal(paths.includes("/v1/webhooks/waffo"), true);
});

Deno.test("production composition options reflect feature flags cleanly", () => {
  assert.deepEqual(productionAppOptions(), {
    billingRoutes: true,
    xmclPlusRoutes: true,
    dedicatedRentalV1Routes: false,
    paymentRoutes: false,
  });
  assert.deepEqual(productionAppOptions({ MOT_V1_ENABLED: "true" }), {
    billingRoutes: true,
    xmclPlusRoutes: true,
    dedicatedRentalV1Routes: true,
    paymentRoutes: false,
  });
});
