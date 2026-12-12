import { createMiddleware } from "hono/factory";
import type { AppConfig } from "../config.ts";
import type { DbFactory } from "../db.ts";
import { createProductionApp } from "../productionComposition.ts";
import { createDbMiddleware } from "../middleware/db.ts";
import type { AppEnv } from "../types.ts";

export type CloudflareRouteSurface = "api" | "ai" | "signaling";

// bson initializes secure randomness at module evaluation time, which Cloudflare
// rejects in Worker global scope. Load the connector only when a route uses it.
export const getCloudflareDb: DbFactory = async (config) => {
  const { createDb } = await import("../db_npm.ts");
  return createDb(config);
};

const platformMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  c.set("waitUntil", (promise) => c.executionCtx.waitUntil(promise));
  await next();
});

export function createCloudflareApp(
  env: AppConfig,
  routeSurface: CloudflareRouteSurface,
) {
  return createProductionApp(
    (app) => {
      app.use("*", createDbMiddleware(getCloudflareDb));
      app.use("*", platformMiddleware);
    },
    env,
    undefined,
    { routeSurface },
  );
}
