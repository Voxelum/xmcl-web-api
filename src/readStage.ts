export function readEndpoint(method: string, path: string) {
  if (method !== "GET") return;
  if (path === "/v1/billing/balance") return "balance";
  if (path === "/v1/dedicated-rental/services") return "services";
}

// Nested timings (runtime may include db_open); never serialize request or error.
export async function readStage<T>(
  endpoint: ReturnType<typeof readEndpoint>,
  stage: "db_open" | "runtime" | "read",
  work: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  let failed = true;
  try {
    const value = await work();
    failed = false;
    return value;
  } finally {
    const elapsedMs = Date.now() - start;
    if (endpoint && (failed || elapsedMs >= 2000)) {
      console.warn("api_read_stage", { endpoint, stage, failed, elapsedMs });
    }
  }
}
