// deno-lint-ignore-file no-explicit-any
import { OpenDeadlineError, type OpenTiming } from "./readStage.ts";
import type { AppConfig } from "./config.ts";
import type { Db, DbFactory, MongoCollection } from "./db.ts";

/**
 * Native MongoDB driver. The module is loaded inside `connect` so Workers do
 * not evaluate BSON before a request. MongoDB 6 with nodejs_compat_v2 uses
 * workerd's supported Node socket APIs; the BSON 7 browser bundle does not.
 */
let dbPromise: Promise<Db> | undefined;
const DB_CONNECT_TIMEOUT_MS = 10_000;

function withConnectionTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new OpenDeadlineError(
            `Mongo connection timed out after ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function connectClient(
  client: { connect(): Promise<unknown>; close(): Promise<void> },
  waitUntil?: (work: Promise<unknown>) => void,
  timeoutMs = DB_CONNECT_TIMEOUT_MS,
) {
  const pending = client.connect();
  try {
    await withConnectionTimeout(pending, timeoutMs);
  } catch (error) {
    // The timeout race does not cancel a late successful handshake.
    const cleanup = pending.catch(() => {}).then(() => client.close()).catch(
      () => {},
    );
    waitUntil?.(cleanup);
    throw error;
  }
}

async function connect(
  config: AppConfig,
  waitUntil?: (work: Promise<unknown>) => void,
  timing?: OpenTiming,
): Promise<Db> {
  let clientUrl = config.MONGO_CONNECION_STRING;
  if (!clientUrl) {
    throw new Error("MONGO_CONNECION_STRING is not set");
  }
  // Cosmos DB requires SCRAM-SHA-1
  if (!clientUrl.includes("authMechanism=")) {
    clientUrl += (clientUrl.includes("?") ? "&" : "?") +
      "authMechanism=SCRAM-SHA-1";
  }
  // URL-encode credentials for strict drivers
  const m = clientUrl.match(/^(mongodb(?:\+srv)?:\/\/)([^:]+):([^@]+)@(.+)$/);
  if (m) {
    const [, scheme, user, pass, rest] = m;
    clientUrl = `${scheme}${encodeURIComponent(user)}:${
      encodeURIComponent(pass)
    }@${rest}`;
  }
  const configuredName = config.MONGODB_NAME?.trim();
  if (config.XMCL_DEPLOYMENT_ENVIRONMENT && !configuredName) {
    throw new Error(
      `MONGODB_NAME is required when XMCL_DEPLOYMENT_ENVIRONMENT=${config.XMCL_DEPLOYMENT_ENVIRONMENT}`,
    );
  }
  const { MongoClient } = await import("mongodb");
  timing?.mark("driverMs");
  const client = new MongoClient(clientUrl, {
    retryWrites: false,
    connectTimeoutMS: DB_CONNECT_TIMEOUT_MS,
    serverSelectionTimeoutMS: DB_CONNECT_TIMEOUT_MS,
    socketTimeoutMS: DB_CONNECT_TIMEOUT_MS,
  });
  if (timing) {
    const heartbeat = () => timing.mark("heartbeatMs");
    const heartbeatFailed = () => timing.mark("heartbeatFailedMs");
    const poolReady = () => timing.mark("poolReadyMs");
    const checkoutStart = () => timing.mark("checkoutStartMs");
    const checkoutFailed = () => timing.mark("checkoutFailedMs");
    const checkedOut = () => timing.mark("checkedOutMs");
    const created = () => timing.mark("createdMs");
    const ready = () => timing.mark("readyMs");
    try {
      client.once("serverHeartbeatSucceeded", heartbeat);
      client.once("serverHeartbeatFailed", heartbeatFailed);
      client.once("connectionPoolReady", poolReady);
      client.once("connectionCheckOutStarted", checkoutStart);
      client.once("connectionCheckOutFailed", checkoutFailed);
      client.once("connectionCheckedOut", checkedOut);
      client.once("connectionCreated", created);
      client.once("connectionReady", ready);
      timing.mark("connectStartMs");
      await connectClient(client, waitUntil);
      timing.mark("connectedMs");
    } catch (error) {
      timing.mark(
        error instanceof OpenDeadlineError ? "deadlineMs" : "connectFailedMs",
      );
      throw error;
    } finally {
      // A timed-out handshake can still emit events during deferred cleanup.
      client.off("serverHeartbeatSucceeded", heartbeat);
      client.off("serverHeartbeatFailed", heartbeatFailed);
      client.off("connectionPoolReady", poolReady);
      client.off("connectionCheckOutStarted", checkoutStart);
      client.off("connectionCheckOutFailed", checkoutFailed);
      client.off("connectionCheckedOut", checkedOut);
      client.off("connectionCreated", created);
      client.off("connectionReady", ready);
    }
  } else {
    await connectClient(client, waitUntil);
  }
  const database = client.db(configuredName || "coturn");
  return {
    close: () => client.close(),
    collection(name: string): MongoCollection {
      return database.collection(name) as unknown as MongoCollection;
    },
  };
}

/**
 * Creates a new driver connection. Cloudflare Workers must use this per
 * request: Node Mongo driver's I/O objects are request-context-bound there and
 * cannot be reused by another Worker request.
 */
export const createDb = connect;

/** Shared connection factory for long-lived Node/Azure processes. */
export const getDb: DbFactory = (config) => {
  if (!dbPromise) {
    dbPromise = connect(config).catch((e) => {
      dbPromise = undefined;
      throw e;
    });
  }
  return dbPromise;
};
