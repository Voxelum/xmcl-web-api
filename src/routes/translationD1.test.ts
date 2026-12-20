import assert from "node:assert/strict";
import { Hono } from "hono";
import { openTranslationTestDb } from "../../tests/support/translationSqlite.ts";
import { D1TranslationStore } from "../translationStore.ts";
import type { AppEnv } from "../types.ts";
import { createTranslationRoutes } from "./translation.ts";

Deno.test("translation routes prefer D1 and keep Azure Table fallback and source headers", async () => {
  const { db, close } = openTranslationTestDb();
  const fetch = globalThis.fetch;
  const configKey = "AZURE_TRANSLATION_TABLE_URL";
  const originalUrl = Deno.env.get(configKey);
  const url =
    "https://translation-route-test.table.core.windows.net/Translations?test=1";
  const key = {
    locale: "ru",
    type: "modrinth",
    projectId: "route-d1",
  } as const;
  const deferred: Promise<unknown>[] = [];
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("waitUntil", (work) => deferred.push(work));
    await next();
  });
  app.route("/", createTranslationRoutes());
  const request = (env: AppEnv["Bindings"]) =>
    app.request(`/translation?type=modrinth&id=${key.projectId}`, {
      headers: { "accept-language": key.locale, "x-real-ip": "d1-route-test" },
    }, env);

  let azureReads = 0;
  let azureWrites = 0;
  try {
    globalThis.fetch = (input, init) => {
      assert.equal(new URL(String(input)).origin, new URL(url).origin);
      if (init?.method === "MERGE") {
        azureWrites++;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      azureReads++;
      return Promise.resolve(Response.json({
        PartitionKey: key.locale,
        RowKey: `modrinth:${key.projectId}`,
        Type: key.type,
        Status: "ready",
        Content: "from Azure",
        ContentType: "text/markdown",
        AccessCount: 10,
      }));
    };
    Deno.env.set(configKey, url);
    const store = new D1TranslationStore(db);
    const row = await store.recordAccess(key);
    const claimed = await store.claim(
      row,
      "seed",
      new Date(Date.now() + 60_000),
    );
    assert.ok(claimed);
    await store.putTranslation(claimed, {
      content: "from D1",
      contentType: "text/html",
      sourceHash: "hash",
      nextProcessAt: new Date(),
    });
    const d1 = await request({
      TRANSLATION_DB: db,
      AZURE_TRANSLATION_TABLE_URL: url,
    });
    assert.equal(d1.status, 200);
    assert.equal(d1.headers.get("x-xmcl-translation-source"), "cloudflare-d1");
    assert.equal(d1.headers.get("content-language"), "ru");
    assert.equal(d1.headers.get("content-type"), "text/html");
    assert.equal(await d1.text(), "from D1");
    await Promise.all(deferred.splice(0));
    assert.equal((await store.get(key))?.accessCount, 2);
    assert.equal(azureReads, 0);

    const azure = await request({});
    assert.equal(azure.status, 200);
    assert.equal(azure.headers.get("x-xmcl-translation-source"), "azure-table");
    assert.equal(await azure.text(), "from Azure");
    await Promise.all(deferred.splice(0));
    assert.equal(azureReads, 2);
    assert.equal(azureWrites, 1);
  } finally {
    globalThis.fetch = fetch;
    if (originalUrl === undefined) Deno.env.delete(configKey);
    else Deno.env.set(configKey, originalUrl);
    close();
  }
});

// Exercise prepare failures and asynchronous first() failures separately.
Deno.test("busy D1 reads never trigger a second demand write", async () => {
  const { db, close } = openTranslationTestDb();
  const original = globalThis.fetch;
  const originalError = console.error;
  const logs: Record<string, unknown>[] = [];
  console.error = (entry) => logs.push(entry);
  const prepare = db.prepare;
  try {
    const app = createTranslationRoutes();
    const errors = [
      new Error("SQLITE_BUSY"),
      new Error("D1_ERROR", { cause: "SQLITE_BUSY: private" }),
      new Error("D1_ERROR", {
        cause: new Error("wrapper", {
          cause: new Error("database is locked"),
        }),
      }),
      "D1_ERROR: database is overloaded",
    ];
    for (const [index, error] of errors.entries()) {
      for (const hit of [true, false]) {
        const queries: string[] = [];
        db.prepare = (query) => {
          queries.push(query);
          if (!index) throw error;
          const stmt = prepare(query);
          stmt.bind = () => stmt;
          stmt.first = () => Promise.reject(error);
          return stmt;
        };
        globalThis.fetch = async () =>
          hit
            ? Response.json({ content: "static" })
            : new Response(null, { status: 404 });
        const response = await app.request(
          `/translation?type=modrinth&id=busy-${index}-${hit}`,
          { headers: { "accept-language": "ru" } },
          { TRANSLATION_DB: db },
        );
        assert.equal(queries.length, 1);
        assert.match(queries[0], /^SELECT /);
        assert.equal(response.status, hit ? 200 : 503);
        if (hit) {
          assert.equal(
            response.headers.get("x-xmcl-translation-source"),
            "static",
          );
          assert.equal(await response.text(), "static");
        } else {
          assert.equal(response.headers.get("retry-after"), "300");
          assert.equal(
            (await response.json()).error,
            "translation_store_unavailable",
          );
        }
        assert.deepEqual(logs.splice(0), [{
          event: "translation.store.read_failed",
          locale: "ru",
          type: "modrinth",
          backend: "d1",
          errorName: error instanceof Error ? "Error" : "UnknownError",
          reason: "busy",
          staticResult: hit ? "hit" : "miss",
        }]);
      }
    }
  } finally {
    console.error = originalError;
    globalThis.fetch = original;
    close();
  }
});

Deno.test("non-busy read errors keep the demand path, empty RETURNING rejects it", async () => {
  const { db, close } = openTranslationTestDb();
  const original = globalThis.fetch;
  const originalError = console.error;
  const logs: Record<string, unknown>[] = [];
  console.error = (entry) => logs.push(entry);
  globalThis.fetch = async () => new Response(null, { status: 404 });
  const prepare = db.prepare;
  try {
    const app = createTranslationRoutes();
    const cycle = new Error("private");
    cycle.cause = cycle;
    const failures = [
      [new Error("D1_ERROR: timed out"), "timeout"],
      [new Error("quota exceeded"), "limit"],
      [new Error("no such table: private"), "schema"],
      [cycle, "unknown"],
      [undefined, undefined],
    ] as const;
    for (const [error, reason] of failures) {
      const queries: string[] = [];
      db.prepare = (query) => {
        queries.push(query);
        const stmt = prepare(query);
        if (query.startsWith("SELECT") && error) {
          stmt.bind = () => stmt;
          stmt.first = () => Promise.reject(error);
        } else if (query.includes("INSERT") && !error) {
          stmt.bind = () => stmt;
          stmt.first = () => Promise.resolve(null);
        }
        return stmt;
      };
      const response = await app.request(
        `/translation?type=modrinth&id=error-${reason}`,
        { headers: { "accept-language": "ru" } },
        { TRANSLATION_DB: db },
      );
      assert.equal(queries.length, 2);
      assert.match(queries[1], /RETURNING 1 AS ok\s*$/);
      assert.equal(logs.length, 1);
      const log = logs.pop()!;
      if (error) {
        assert.equal(response.status, 202);
        assert.equal(log.reason, reason);
        assert.equal(log.staticResult, undefined);
      } else {
        assert.equal(response.status, 503);
        assert.equal(
          (await response.json()).error,
          "translation_store_unavailable",
        );
        assert.equal(log.event, "translation.access_record.failed");
      }
    }
  } finally {
    console.error = originalError;
    globalThis.fetch = original;
    close();
  }
});

Deno.test("D1 demand starts at one, increments on repeat misses and deferred static/KV hits", async () => {
  const { db, close } = openTranslationTestDb();
  const original = globalThis.fetch;
  const deferred: Promise<unknown>[] = [];
  const store = new D1TranslationStore(db);
  const prepare = db.prepare;
  const writes: string[] = [];
  db.prepare = (query) => {
    if (query.includes("INSERT")) writes.push(query);
    return prepare(query);
  };
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("waitUntil", (work) => deferred.push(work));
    await next();
  });
  app.route("/", createTranslationRoutes());
  try {
    const cases = [
      ["miss", "count", 1],
      ["miss", "count", 2],
      ["static", "static-count", 1],
      ["cloudflare-kv", "static-count", 2],
    ] as const;
    for (const [index, [source, projectId, expected]] of cases.entries()) {
      const key = { locale: "ru", type: "modrinth", projectId } as const;
      globalThis.fetch = async () =>
        source === "static"
          ? Response.json({ content: "static" })
          : new Response(null, { status: 404 });
      const response = await app.request(
        `/translation?type=modrinth&id=${projectId}`,
        { headers: { "accept-language": "ru" } },
        {
          TRANSLATION_DB: db,
          TRANSLATION_CACHE: source === "cloudflare-kv"
            ? {
              async get() {
                return {
                  ...key,
                  version: 1,
                  content: "edge",
                  contentType: "text/html",
                  updatedAt: new Date().toISOString(),
                  validUntil: new Date(Date.now() + 60000).toISOString(),
                };
              },
              async put() {},
            }
            : undefined,
        },
      );
      if (source === "miss") {
        assert.equal(response.status, 202);
        assert.equal(response.headers.get("retry-after"), "300");
        assert.equal(deferred.length, 0);
      } else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-xmcl-translation-source"), source);
        assert.equal(deferred.length, 1);
      }
      await Promise.all(deferred.splice(0));
      assert.equal(writes.length, index + 1);
      assert.match(writes[index], /RETURNING 1 AS ok\s*$/);
      assert.equal((await store.get(key))?.accessCount, expected);
    }
  } finally {
    globalThis.fetch = original;
    close();
  }
});
