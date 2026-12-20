import { createMiddleware } from "hono/factory";
import type { AppConfig } from "../config.ts";
import type { OpenTiming } from "../readStage.ts";
import type { Db } from "../db.ts";
import { createProductionApp } from "../productionComposition.ts";
import { createDbMiddleware } from "../middleware/db.ts";
import type { AppEnv } from "../types.ts";

export type CloudflareRouteSurface = "api" | "ai" | "signaling";

// bson initializes secure randomness at module evaluation time, which Cloudflare
// rejects in Worker global scope. Load the connector only when a route uses it.
type WorkerFactory = (
  config: AppConfig,
  waitUntil: (work: Promise<unknown>) => void,
  timing?: OpenTiming,
) => Promise<Db>;
export const getCloudflareDb: WorkerFactory = async (
  config,
  waitUntil,
  timing,
) => {
  const { createDb } = await import("../db_npm.ts");
  timing?.mark("connectorMs");
  return createDb(config, waitUntil, timing);
};

export function workerDatabase(factory: WorkerFactory) {
  return createMiddleware<AppEnv>(async (c, next) => {
    let connection: Promise<Db> | undefined;
    const background: Promise<unknown>[] = [];
    c.set("waitUntil", (work) => {
      background.push(work);
      c.executionCtx.waitUntil(work);
    });
    try {
      await createDbMiddleware((config, timing) =>
        connection = factory(
          config,
          (work) => c.executionCtx.waitUntil(work),
          timing,
        )
      )(
        c,
        next,
      );
    } finally {
      // Streaming settlement can use Mongo after the response is returned.
      if (connection || background.length) {
        const dispose = async () => {
          while (background.length) {
            await Promise.allSettled(background.splice(0));
          }
          const db = await connection?.catch(() => undefined);
          await db?.close?.();
        };
        c.executionCtx.waitUntil(dispose());
      }
    }
  });
}

export function createCloudflareApp(
  env: AppConfig,
  routeSurface: CloudflareRouteSurface,
) {
  return createProductionApp(
    (app) => {
      app.use("*", workerDatabase(getCloudflareDb));
    },
    env,
    undefined,
    { routeSurface },
  );
}

export async function withScheduledDb(
  db: Db,
  run: (db: Db) => Promise<void>,
) {
  try {
    await run(db);
  } finally {
    await db.close?.();
  }
}
