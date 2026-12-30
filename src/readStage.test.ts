import assert from "node:assert/strict";
import { readEndpoint, readStage } from "./readStage.ts";

Deno.test("read stages preserve failures and log only bounded fields", async () => {
  assert.equal(readEndpoint("POST", "/v1/billing/balance"), undefined);
  assert.equal(
    readEndpoint("GET", "/v1/dedicated-rental/services/id"),
    undefined,
  );
  const original = console.warn;
  const logs: unknown[][] = [];
  console.warn = (...args) => logs.push(args);
  try {
    const error = Error("private");
    for (
      const path of ["/v1/billing/balance", "/v1/dedicated-rental/services"]
    ) {
      const endpoint = readEndpoint("GET", path);
      await assert.rejects(
        readStage(endpoint, "db_open", () => Promise.reject(error)),
        (e) => e === error,
      );
    }
    assert.equal(logs.length, 2);
    assert(!JSON.stringify(logs).includes("private"));
  } finally {
    console.warn = original;
  }
});

Deno.test("slow open records first offsets only; fast opens stay silent", async () => {
  const { OpenTiming } = await import("./readStage.ts");
  const now = Date.now, warn = console.warn;
  const logs: unknown[][] = [];
  let clock = 0;
  Date.now = () => clock;
  console.warn = (...args) => logs.push(args);
  try {
    for (const duration of [1999, 2000]) {
      clock = 0;
      const timing = new OpenTiming();
      clock = 1;
      timing.mark("private" as Parameters<typeof timing.mark>[0]);
      await readStage("balance", "db_open", async () => {
        clock = 10;
        timing.mark("connectStartMs");
        clock = 900;
        timing.mark("createdMs");
        clock = 1100;
        timing.mark("createdMs");
        clock = duration;
        timing.mark("connectedMs");
      }, timing);
    }
    assert.deepEqual(logs, [["api_read_stage", {
      endpoint: "balance",
      stage: "db_open",
      failed: false,
      elapsedMs: 2000,
      connectStartMs: 10,
      createdMs: 900,
      connectedMs: 2000,
    }]]);
  } finally {
    Date.now = now;
    console.warn = warn;
  }
});

Deno.test("dedicated POST open labels omit service identifiers", () => {
  const base = "/v1/dedicated-rental/services/private";
  assert.equal(readEndpoint("POST", `${base}/stop`), "stop");
  assert.equal(readEndpoint("POST", `${base}/stop/extra`), undefined);
  for (const action of ["heartbeat", "ready", "enroll"]) {
    assert.equal(
      readEndpoint("POST", `/internal/dedicated-v1/${action}`),
      action,
    );
  }
});

Deno.test("Waffo db_open labels only match exact POST paths", () => {
  for (const [path, label] of [
    ["/v1/billing/waffo/orders", "waffoOrders"],
    ["/v1/webhooks/waffo", "waffoWebhook"],
  ]) {
    assert.equal(readEndpoint("POST", path), label);
    assert.equal(readEndpoint("GET", path), undefined);
    assert.equal(readEndpoint("POST", `${path}/extra`), undefined);
  }
});
