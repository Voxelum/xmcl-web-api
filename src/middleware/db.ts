import { AccountError } from "../account.ts";
import {
  openFailure,
  OpenTiming,
  readEndpoint,
  readStage,
} from "../readStage.ts";
import { createMiddleware } from "hono/factory";
import { type AppConfig, getConfig } from "../config.ts";
import type { Db, DbFactory } from "../db.ts";
import type { AppEnv } from "../types.ts";

/**
 * Creates a DB middleware that exposes a lazy `getDb()` on the context.
 * The `factory` parameter is the platform-specific DB connector.
 */
export function createDbMiddleware(
  factory: (config: AppConfig, timing?: OpenTiming) => ReturnType<DbFactory>,
  configResolver: (context: Parameters<typeof getConfig>[0]) => AppConfig =
    getConfig,
) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const config = configResolver(c);
    // Factories can be global-pool backed (Node/Azure) or per-request
    // (Cloudflare). Cache only in this request context in both cases.
    let dbPromise: Promise<Db> | undefined;
    c.set("getDb", () => {
      if (!dbPromise) {
        const endpoint = readEndpoint(c.req.method, c.req.path);
        if (endpoint) {
          const timing = new OpenTiming();
          dbPromise = readStage(
            endpoint,
            "db_open",
            () => factory(config, timing),
            timing,
          );
          if (endpoint === "refresh") {
            dbPromise = dbPromise.catch((error) => {
              if (openFailure(error) !== "other") {
                throw new AccountError(503, "account_unavailable");
              }
              throw error;
            });
          }
        } else {
          dbPromise = factory(config);
        }
      }
      return dbPromise;
    });
    await next();
  });
}
