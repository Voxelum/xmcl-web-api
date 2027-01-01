import assert from "node:assert/strict";
import { simulationHost, tick } from "./shadow_translation_gateway.ts";
import { openTranslationTestDb } from "../tests/support/translationSqlite.ts";
import { D1TranslationStore } from "../src/translationD1Store.ts";
import { getHasher } from "../src/hasher.ts";
const key = {
  type: "modrinth",
  projectId: "fixture",
  locale: "zh-CN",
} as const;
const secret = crypto.randomUUID();
async function fixture() {
  const { db, sql, close } = openTranslationTestDb();
  const store = new D1TranslationStore(db);
  await store.recordAccess(key, new Date(0));
  sql.exec("UPDATE translations SET content='prior',source_hash='old'");
  let body = "Flower";
  const host = simulationHost(
    db,
    () => Promise.resolve(Response.json({ body })),
    secret,
  );
  const post = (path: string, data?: unknown) =>
    host.handle(
      new Request("https://simulation.invalid/" + path, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify(data),
      }),
    );
  return {
    host,
    post,
    sql,
    close,
    row: () => store.get(key),
    change: () => body = "Cloud",
  };
}
Deno.test("simulated ticks: disabled, authorization, exclusive scheduling, one translation, rollback", async () => {
  const { host, post, close, row } = await fixture();
  try {
    assert.equal((await post("claim")).status, 404);
    assert.ok(
      await host.scheduled(() => {
        assert.equal(host.switchMode(true), false);
        return Promise.resolve();
      }),
    );
    assert.ok(host.switchMode(true));
    assert.equal(await host.scheduled(() => assert.fail()), false);
    assert.equal(
      await tick(host.handle, "wrong", () => assert.fail()),
      401,
    );
    assert.equal((await post("sql")).status, 404);
    assert.equal((await post("claim", { sql: "anything" })).status, 400);
    let calls = 0;
    const run = () =>
      tick(host.handle, secret, (text, locale) => {
        calls++;
        assert.equal(text, "Flower");
        assert.equal(locale, "zh-CN");
        return Promise.resolve("花");
      });
    assert.deepEqual(await Promise.all([run(), run()]), [200, 409]);
    assert.equal(await run(), 204);
    assert.equal(calls, 1);
    assert.equal((await row())?.sourceHash, (await getHasher())("Flower"));
    assert.equal((await row())?.content, "花");
    assert.ok(host.switchMode(false));
    assert.ok(await host.scheduled(() => Promise.resolve()));
  } finally {
    close();
  }
});
for (
  const scenario of [
    "expired",
    "changed",
    "rollback",
    "bad reply",
    "hash CAS",
    "replay",
  ]
) {
  Deno.test(`finish: ${scenario}`, async () => {
    const { host, post, close, row, sql, change } = await fixture();
    try {
      host.switchMode(true);
      const { ticket } = await (await post("claim")).json();
      assert.equal((await post("claim")).status, 204);
      const finish = () =>
        post("finish", {
          ticket,
          translation: scenario === "bad reply" ? " " : "花",
        });
      assert.equal(
        (await post("finish", { ticket: "wrong", translation: "fake" })).status,
        409,
      );
      if (scenario === "expired") {
        sql.exec(
          "UPDATE translations SET lease_expires_at='2001-01-01T00:00:00Z'",
        );
      }
      if (scenario === "hash CAS") {
        sql.exec("UPDATE translations SET source_hash='newer'");
      }
      if (scenario === "changed") change();
      if (scenario === "rollback") {
        host.switchMode(false);
        assert.equal((await finish()).status, 404);
        host.switchMode(true);
      }
      if (scenario === "replay") assert.equal((await finish()).status, 200);
      assert.equal(
        (await finish()).status,
        scenario === "bad reply" ? 422 : 409,
      );
      assert.equal(
        (await row())?.content,
        scenario === "replay" ? "花" : "prior",
      );
      if (scenario === "bad reply" || scenario === "changed") {
        assert.ok(
          Date.parse((await row())!.nextProcessAt) > Date.now() + 800000,
        );
      }
    } finally {
      close();
    }
  });
}
