import assert from "node:assert/strict";
import { rehearse } from "./shadow_translation_pilot.ts";
import { openTranslationTestDb } from "../tests/support/translationSqlite.ts";
import { D1TranslationStore } from "../src/translationD1Store.ts";
Deno.test("disabled, synthetic translation and truncated response", async () => {
  assert.equal(await rehearse(), undefined);
  const run = await rehearse(
    true,
    async () =>
      Response.json({ done: true, done_reason: "stop", response: "蓝花" }),
  );
  assert.equal(run?.row?.content, "蓝花");
  const bad = await rehearse(
    true,
    async () =>
      Response.json({ done: true, done_reason: "length", response: "partial" }),
  );
  assert.equal(bad?.row?.content, undefined);
  assert.equal(bad?.result.failed, 1);
});
Deno.test("strict writes reject expired owner, duplicate claim and changed hash", async () => {
  const { db, close, sql } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db, true);
    const key = {
      locale: "zh-CN",
      type: "modrinth",
      projectId: "fixture",
    } as const;
    const row = await store.recordAccess(key, new Date(0));
    const old = await store.claim(row, "old", new Date(1));
    assert.ok(old);
    const input = {
      content: "late",
      contentType: "text/markdown",
      sourceHash: "new",
      nextProcessAt: new Date(),
    } as const;
    await assert.rejects(
      store.putTranslation(old, input),
      /lost its translation lease/,
    );
    const live = await store.claim(old, "live", new Date(Date.now() + 60000));
    assert.ok(live);
    assert.equal(
      await store.claim(old, "duplicate", new Date(Date.now() + 60000)),
      undefined,
    );
    sql.exec("UPDATE translations SET source_hash='changed', content='prior'");
    await assert.rejects(
      store.putTranslation(live, input),
      /lost its translation lease/,
    );
    assert.equal((await store.get(key))?.content, "prior");
  } finally {
    close();
  }
});
