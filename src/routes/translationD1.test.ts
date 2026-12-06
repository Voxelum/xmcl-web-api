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
