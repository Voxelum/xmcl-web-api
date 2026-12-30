import assert from "node:assert/strict";
import { openTranslationTestDb } from "../../tests/support/translationSqlite.ts";
import { edgeCacheKey } from "../../src/translationEdgeCache.ts";
import { D1TranslationStore } from "../../src/translationStore.ts";
import apiWorker from "./worker.ts";

async function sweep(env: Record<string, unknown>, now: Date) {
  const tasks: Promise<unknown>[] = [];
  apiWorker.scheduled(
    { scheduledTime: now.getTime(), cron: "*/5 * * * *" },
    env,
    {
      waitUntil: (task) => tasks.push(task),
      passThroughOnException() {},
      props: {},
    },
  );
  await Promise.all(tasks);
}

Deno.test("scheduled translation uses D1 with or without the Azure URL and falls back to Azure without a D1 binding", async () => {
  const { db, close } = openTranslationTestDb();
  const fetch = globalThis.fetch;
  const url =
    "https://translation-scheduled-test.table.core.windows.net/Translations?test=1";
  let azureQueries = 0;
  try {
    globalThis.fetch = (input) => {
      const requested = new URL(String(input));
      assert.equal(requested.origin, new URL(url).origin);
      assert.equal(requested.pathname, "/Translations()");
      assert.match(
        requested.searchParams.get("$filter") ?? "",
        /^NextProcessAt le /,
      );
      azureQueries++;
      return Promise.resolve(Response.json({ value: [] }));
    };
    const now = new Date();
    const resume = new Date(now.getTime() + 60 * 60_000);
    const store = new D1TranslationStore(db);
    const writes = new Map<string, string>();
    const base = {
      AGNES_API_KEYS: '["test-key"]',
      TRANSLATION_DB: db,
      TRANSLATION_CACHE: {
        get() {
          return Promise.resolve(undefined);
        },
        put(key: string, value: string) {
          writes.set(key, value);
          return Promise.resolve();
        },
      },
    };
    for (
      const [projectId, azureUrl] of [["d1-only", undefined], ["d1-first", url]]
    ) {
      const key = {
        locale: "ru",
        type: "modrinth",
        projectId: projectId!,
      } as const;
      const row = await store.recordAccess(key, now);
      const leased = await store.claim(row, `lease-${projectId}`, resume);
      assert.ok(leased);
      await store.stageEdgeSync(leased, {
        content: "staged translation",
        contentType: "text/markdown",
        sourceHash: "hash",
        nextProcessAt: resume,
      });
      await store.retryEdgeSync(leased, now);
      const env = { ...base, AZURE_TRANSLATION_TABLE_URL: azureUrl };
      await sweep({ ...env, AGNES_API_KEYS: undefined }, now);
      assert.equal(writes.has(edgeCacheKey(key)), false);
      await sweep(env, now);
      assert.equal(
        JSON.parse(writes.get(edgeCacheKey(key))!).content,
        "staged translation",
      );
      const finished = await store.get(key);
      assert.equal(finished?.status, "ready");
      assert.equal(finished?.edgeSyncPending, false);
      assert.equal(finished?.nextProcessAt, resume.toISOString());
      assert.equal(azureQueries, 0);
    }
    await sweep({
      AZURE_TRANSLATION_TABLE_URL: url,
      AGNES_API_KEYS: base.AGNES_API_KEYS,
    }, now);
    assert.equal(azureQueries, 1);
  } finally {
    globalThis.fetch = fetch;
    close();
  }
});

Deno.test("scheduled list failure logs only fixed diagnostics", async () => {
  const original = console.error;
  const events: unknown[] = [];
  try {
    console.error = (event) => events.push(event);
    await sweep({
      AGNES_API_KEYS: '["test-key"]',
      TRANSLATION_DB: {
        prepare() {
          throw new Error("D1_ERROR: SQLITE_BUSY secret");
        },
      },
    }, new Date());
    assert.deepEqual(events, [{
      event: "translation.scheduled.failed",
      stage: "list_due",
      reason: "busy",
    }]);
  } finally {
    console.error = original;
  }
});
