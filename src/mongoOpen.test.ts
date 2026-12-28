import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AppEnv } from "./types.ts";
import type { AccountRuntime } from "./accountRuntime.ts";
import { createDbMiddleware } from "./middleware/db.ts";
import { createSessionRoutes } from "./routes/session.ts";
import { createXmclPlusRoutes } from "./routes/xmclPlus.ts";
import { OpenDeadlineError, readEndpoint } from "./readStage.ts";
import type { WaffoService } from "./waffo.ts";

Deno.test("refresh converts only known open failures, never retries or maps query errors", async () => {
  const warn = console.warn, logs: unknown[][] = [];
  console.warn = (...args) => logs.push(args);
  try {
    for (
      const [name, category, status] of [
        ["MongoServerSelectionError", "server_selection", 503],
        ["MongoNetworkTimeoutError", "network_timeout", 503],
        ["MongoNetworkError", "network", 503],
        ["deadline", "deadline", 503],
        ["TypeError", "other", 500],
        ["MongoServerSelectionError", undefined, 500],
      ] as const
    ) {
      const error = name === "deadline"
        ? new OpenDeadlineError("private")
        : Object.assign(Error("private"), { name });
      const app = new Hono<AppEnv>();
      let opens = 0, queries = 0;
      app.use(createDbMiddleware(() => {
        opens++;
        if (category) return Promise.reject(error);
        return Promise.resolve({
          collection() {
            throw Error();
          },
        });
      }));
      app.route(
        "/",
        createSessionRoutes(async (c) => {
          await c.var.getDb();
          return {
            sessions: {
              refresh() {
                queries++;
                throw error;
              },
            },
          } as unknown as AccountRuntime;
        }),
      );
      logs.length = 0;
      const response = await app.request("/v1/sessions/refresh", {
        method: "POST",
        body: "{}",
      });
      assert.equal(response.status, status);
      assert.equal(opens, 1);
      assert.equal(queries, category ? 0 : 1);
      assert.equal(logs.length, category ? 1 : 0);
      if (category) {
        assert.match(
          JSON.stringify(logs),
          new RegExp(`"failure":"${category}"`),
        );
      }
      assert(!JSON.stringify(logs).includes("private"));
      assert(!(await response.text()).includes("private"));
    }
  } finally {
    console.warn = warn;
  }
});

Deno.test("Plus offer preserves auth and pricing validation without opening Mongo", async () => {
  for (
    const [action, label] of [
      ["offer", "plusOffer"],
      ["status", "plusStatus"],
      ["allowances", "plusAllowances"],
    ]
  ) {
    const path = "/v1/xmcl-plus/" + action;
    assert.equal(readEndpoint("GET", path), label);
    assert.equal(readEndpoint("POST", path), undefined);
  }
  const app = new Hono<AppEnv>();
  let opens = 0, checks = 0;
  app.use(createDbMiddleware(() => {
    opens++;
    return Promise.reject(Error());
  }));
  const runtime = {
    sessions: {
      verify: () =>
        Promise.resolve({ accountId: "account", scopes: ["account:read"] }),
    },
  } as unknown as AccountRuntime;
  app.route(
    "/",
    createXmclPlusRoutes(undefined, () => Promise.resolve(runtime), {
      isSubscriptionConfigured() {
        checks++;
        return Promise.resolve(true);
      },
    } as WaffoService),
  );
  const path = "/v1/xmcl-plus/offer",
    headers = { authorization: "Bearer test" };
  const key = "BILLING_RATES_JSON", old = Deno.env.get(key);
  try {
    Deno.env.set(key, "[]");
    assert.equal((await app.request(path)).status, 401);
    const response = await app.request(path, { headers });
    assert.equal(response.status, 200);
    assert.equal(
      (await response.json()).checkoutModes.subscription.enabled,
      true,
    );
    Deno.env.set(key, "invalid");
    assert.equal((await app.request(path, { headers })).status, 503);
    assert.equal(opens, 0);
    assert.equal(checks, 1);
  } finally {
    if (old === undefined) Deno.env.delete(key);
    else Deno.env.set(key, old);
  }
});
