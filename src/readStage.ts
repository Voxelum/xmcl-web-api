export function readEndpoint(method: string, path: string) {
  if (method === "POST") {
    if (path === "/v1/billing/waffo/orders") return "waffoOrders";
    if (path === "/v1/webhooks/waffo") return "waffoWebhook";
    if (path === "/v1/sessions/refresh") return "refresh";
    if (/^\/v1\/dedicated-rental\/services\/[^/]+\/stop$/.test(path)) {
      return "stop";
    }
    for (const action of ["enroll", "ready", "heartbeat"] as const) {
      if (path === `/internal/dedicated-v1/${action}`) return action;
    }
    if (
      /^\/v1\/dedicated-rental\/services\/[^/]+\/world\/upload\/(prepare|commit)$/
        .test(path)
    ) {
      return "worldUpload";
    }
  }
  if (method !== "GET") return;
  if (path === "/v1/xmcl-plus/offer") return "plusOffer";
  if (path === "/v1/xmcl-plus/status") return "plusStatus";
  if (path === "/v1/xmcl-plus/allowances") return "plusAllowances";
  if (path === "/v1/billing/balance") return "balance";
  if (path === "/v1/dedicated-rental/services") return "services";
}

export class OpenDeadlineError extends Error {}

// Only classify rejections from the DB factory, never subsequent operations.
export function openFailure(error: unknown) {
  if (error instanceof OpenDeadlineError) return "deadline";
  if (error instanceof Error) {
    switch (error.name) {
      case "MongoServerSelectionError":
        return "server_selection";
      case "MongoNetworkTimeoutError":
        return "network_timeout";
      case "MongoNetworkError":
        return "network";
    }
  }
  return "other";
}

const openMilestones = [
  "connectorMs",
  "driverMs",
  "connectStartMs",
  "heartbeatMs",
  "heartbeatFailedMs",
  "poolReadyMs",
  "checkoutStartMs",
  "checkoutFailedMs",
  "checkedOutMs",
  "createdMs",
  "readyMs",
  "connectedMs",
  "deadlineMs",
  "connectFailedMs",
] as const;
type Milestone = typeof openMilestones[number];
type Offsets = Partial<Record<Milestone, number>>;

// First events across the client, not necessarily the same server/connection.
// Offsets from db_open start overlap; do not sum or infer authentication time.
export class OpenTiming {
  readonly start = Date.now();
  readonly #offsets: Offsets = {};

  mark(key: Milestone) {
    this.#offsets[key] ??= Date.now() - this.start;
  }

  snapshot(): Offsets {
    const result: Offsets = {};
    for (const key of openMilestones) {
      const value = this.#offsets[key];
      if (value !== undefined && Number.isFinite(value)) result[key] = value;
    }
    return result;
  }
}

// Nested timings (runtime may include db_open); never serialize request or error.
export async function readStage<T>(
  endpoint: ReturnType<typeof readEndpoint>,
  stage: "db_open" | "runtime" | "read",
  work: () => Promise<T>,
  timing?: OpenTiming,
): Promise<T> {
  const start = timing?.start ?? Date.now();
  let failed = true;
  let failure: ReturnType<typeof openFailure> | undefined;
  try {
    const value = await work();
    failed = false;
    return value;
  } catch (error) {
    if (stage === "db_open") failure = openFailure(error);
    throw error;
  } finally {
    const elapsedMs = Date.now() - start;
    if (endpoint && (failed || elapsedMs >= 2000)) {
      console.warn("api_read_stage", {
        endpoint,
        stage,
        failed,
        elapsedMs,
        ...(failure ? { failure } : {}),
        ...timing?.snapshot(),
      });
    }
  }
}
