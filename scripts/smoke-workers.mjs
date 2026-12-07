import assert from "node:assert/strict";

const DEFAULT_ENDPOINTS = {
  staging: {
    api: "https://api-staging.xmcl.app",
    ai: "https://ai-staging.xmcl.app",
    signaling: "https://signaling-staging.xmcl.app",
  },
  production: {
    api: "https://api.xmcl.app",
    ai: "https://ai.xmcl.app",
    signaling: "https://signaling.xmcl.app",
  },
};

async function fetchWithRetry(
  fetchImpl,
  url,
  init,
  { attempts = 5, retryDelayMs = 2000 } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchImpl(url, init);
      // Newly deployed Workers / updated secrets / Custom Domains can briefly
      // return 503 during Cloudflare edge propagation.
      if (res.status !== 503 || attempt === attempts) {
        return res;
      }
    } catch (error) {
      lastError = error;
      if (attempt === attempts) throw error;
    }
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  throw lastError;
}

export async function runSmokeSuite(
  endpoints,
  fetchImpl = fetch,
  retryOptions = { attempts: 1, retryDelayMs: 0 },
) {
  const results = [];
  const request = (url, init) => fetchWithRetry(fetchImpl, url, init, retryOptions);

  // 1. API surface: GET /, HEAD / (DPoP clock Date header), GET /flights
  {
    const res = await request(`${endpoints.api}/`);
    assert.equal(res.status, 200, `API GET / expected 200, got ${res.status}`);
    const routes = await res.json();
    assert.ok(Array.isArray(routes), "API GET / must return route array");
    assert.ok(
      routes.includes("/flights"),
      "API surface must expose /flights",
    );
    assert.ok(
      !routes.includes("/v1/chat/completions"),
      "API surface must not expose AI route",
    );
    assert.ok(
      !routes.includes("/v1/multiplayer/rooms"),
      "API surface must not expose signaling route",
    );
    results.push("api: GET / ok");
  }

  {
    const res = await request(`${endpoints.api}/`, { method: "HEAD" });
    assert.equal(
      res.status,
      200,
      `API HEAD / expected 200, got ${res.status}`,
    );
    const dateHeader = res.headers.get("date");
    assert.ok(
      dateHeader && !Number.isNaN(Date.parse(dateHeader)),
      "API HEAD / must return a valid Date header for launcher DPoP clock sync",
    );
    results.push("api: HEAD / Date ok");
  }

  {
    const res = await request(`${endpoints.api}/flights`);
    assert.equal(
      res.status,
      200,
      `API GET /flights expected 200, got ${res.status}`,
    );
    const body = await res.json();
    assert.equal(typeof body, "object", "API /flights must return JSON object");
    results.push("api: GET /flights ok");
  }

  {
    const res = await request(`${endpoints.api}/v1/account`);
    assert.equal(
      res.status,
      401,
      `API GET /v1/account unauthenticated expected 401, got ${res.status}`,
    );
    results.push("api: GET /v1/account auth-gate 401 ok");
  }

  // 2. AI surface: GET /, POST /v1/chat/completions unauthenticated -> 401
  {
    const res = await request(`${endpoints.ai}/`);
    assert.equal(res.status, 200, `AI GET / expected 200, got ${res.status}`);
    const routes = await res.json();
    assert.ok(Array.isArray(routes), "AI GET / must return route array");
    assert.ok(
      routes.includes("/v1/chat/completions"),
      "AI surface must expose /v1/chat/completions",
    );
    assert.ok(
      !routes.includes("/flights"),
      "AI surface must not expose API routes",
    );
    results.push("ai: GET / ok");
  }

  {
    const res = await request(`${endpoints.ai}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(
      res.status,
      401,
      `AI POST /v1/chat/completions unauthenticated expected 401, got ${res.status}`,
    );
    results.push("ai: POST /v1/chat/completions auth-gate 401 ok");
  }

  // 3. Signaling surface: GET /, POST /v1/multiplayer/rooms unauthenticated -> 401
  {
    const res = await request(`${endpoints.signaling}/`);
    assert.equal(
      res.status,
      200,
      `Signaling GET / expected 200, got ${res.status}`,
    );
    const routes = await res.json();
    assert.ok(
      Array.isArray(routes),
      "Signaling GET / must return route array",
    );
    assert.ok(
      routes.includes("/v1/multiplayer/rooms"),
      "Signaling surface must expose /v1/multiplayer/rooms",
    );
    assert.ok(
      routes.includes("/v1/rtc/official"),
      "Signaling surface must expose /v1/rtc/official",
    );
    assert.ok(
      !routes.includes("/flights"),
      "Signaling surface must not expose API routes",
    );
    results.push("signaling: GET / ok");
  }

  {
    const res = await request(`${endpoints.signaling}/v1/multiplayer/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(
      res.status,
      401,
      `Signaling POST /v1/multiplayer/rooms unauthenticated expected 401, got ${res.status}`,
    );
    results.push("signaling: POST /v1/multiplayer/rooms auth-gate 401 ok");
  }

  return results;
}

async function main() {
  const envName = process.argv.find((value) => value.startsWith("--env="))
    ?.slice("--env=".length) ?? "staging";
  const defaults = DEFAULT_ENDPOINTS[envName];
  if (!defaults) {
    throw new Error(
      `Unsupported smoke target --env=${envName} (expected staging or production)`,
    );
  }
  const endpoints = {
    api: process.env.SMOKE_API_URL || defaults.api,
    ai: process.env.SMOKE_AI_URL || defaults.ai,
    signaling: process.env.SMOKE_SIGNALING_URL || defaults.signaling,
  };
  const results = await runSmokeSuite(endpoints, fetch, {
    attempts: 6,
    retryDelayMs: 3000,
  });
  for (const line of results) {
    console.log(`[smoke:${envName}] ${line}`);
  }
}

if (process.argv[1]?.endsWith("smoke-workers.mjs")) {
  main().catch((error) => {
    console.error(`Smoke test failed: ${error.message}`);
    process.exitCode = 1;
  });
}
