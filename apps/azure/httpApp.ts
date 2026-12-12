import { createProductionApp } from "../../src/productionComposition.ts";
import { createDbMiddleware } from "../../src/middleware/db.ts";
import { geoipMiddleware } from "../../src/middleware/geoip.ts";
import { getDb } from "../../src/db_npm.ts";

/**
 * Azure is a cold API mirror. It intentionally mounts the same static `api`
 * surface as the primary Cloudflare API Worker, without AI, signaling, cron,
 * or platform-specific control planes.
 */
export function createAzureHttpApp(
  environment: Record<string, string | undefined>,
) {
  return createProductionApp(
    (hono) => {
      hono.use("*", geoipMiddleware);
      hono.use("*", createDbMiddleware(getDb));
    },
    environment,
    undefined,
    { routeSurface: "api" },
  );
}
