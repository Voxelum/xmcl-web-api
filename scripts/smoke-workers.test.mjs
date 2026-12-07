import assert from "node:assert/strict";
import test from "node:test";
import { runSmokeSuite } from "./smoke-workers.mjs";

test("smoke suite validates all three surfaces, Date header, and auth gates", async () => {
  const endpoints = {
    api: "https://api-staging.xmcl.app",
    ai: "https://ai-staging.xmcl.app",
    signaling: "https://signaling-staging.xmcl.app",
  };

  const results = await runSmokeSuite(endpoints, async (url, init) => {
    const method = init?.method ?? "GET";
    if (url === `${endpoints.api}/` && method === "GET") {
      return Response.json(["/flights", "/v1/account"]);
    }
    if (url === `${endpoints.api}/` && method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { Date: new Date().toUTCString() },
      });
    }
    if (url === `${endpoints.api}/flights`) {
      return Response.json({ enableNewFlow: true });
    }
    if (url === `${endpoints.api}/v1/account`) {
      return Response.json({ error: "authentication_required" }, { status: 401 });
    }
    if (url === `${endpoints.ai}/`) {
      return Response.json(["/v1/chat/completions"]);
    }
    if (url === `${endpoints.ai}/v1/chat/completions`) {
      return Response.json({ error: "authentication_required" }, { status: 401 });
    }
    if (url === `${endpoints.signaling}/`) {
      return Response.json(["/v1/multiplayer/rooms", "/v1/rtc/official"]);
    }
    if (url === `${endpoints.signaling}/v1/multiplayer/rooms`) {
      return Response.json({ error: "authentication_required" }, { status: 401 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });

  assert.equal(results.length, 8);
});

test("smoke suite fails if a Worker returns 503 environment misconfiguration", async () => {
  const endpoints = {
    api: "https://api-staging.xmcl.app",
    ai: "https://ai-staging.xmcl.app",
    signaling: "https://signaling-staging.xmcl.app",
  };
  await assert.rejects(
    () =>
      runSmokeSuite(endpoints, async () =>
        Response.json(
          { error: "staging_database_required" },
          { status: 503 },
        )
      ),
    /expected 200, got 503/,
  );
});
