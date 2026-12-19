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
