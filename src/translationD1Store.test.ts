import assert from "node:assert/strict";
import { openTranslationTestDb } from "../tests/support/translationSqlite.ts";
import {
  D1TranslationStore,
  type TranslationKey,
  type TranslationRecord,
} from "./translationStore.ts";

const t0 = new Date("2000-01-01T00:00:00.000Z");
const t1 = new Date("2000-01-01T00:01:00.000Z");
const t2 = new Date("2000-01-01T00:02:00.000Z");
const future = new Date("2099-01-01T00:00:00.000Z");
const refresh = new Date("2099-01-02T00:00:00.000Z");
const key: TranslationKey = {
  locale: "zh-CN",
  type: "modrinth",
  projectId: "ProjectA",
};
const input = {
  content: "翻译 'with\nMarkdown'",
  contentType: "text/markdown",
  sourceHash: "hash-1",
  nextProcessAt: refresh,
} as const;

Deno.test("D1 access upsert is atomic, keyed by locale and type, and keeps ready content and scheduling", async () => {
  const { db, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db);
    assert.equal(await store.get(key), undefined);
    const first = await store.recordAccess(key, t1);
    assert.equal(first.status, "pending");
    assert.equal(first.accessCount, 1);
    assert.equal(first.contentType, "text/markdown");
    assert.equal(first.firstAccessedAt, t1.toISOString());
    assert.equal(first.lastAccessedAt, first.firstAccessedAt);
    assert.equal(first.updatedAt, first.firstAccessedAt);
    assert.equal(first.nextProcessAt, first.firstAccessedAt);
    const bumps = await Promise.all(
      Array.from({ length: 10 }, () => store.recordAccess(key, t2)),
    );
    assert.deepEqual(bumps.map(({ accessCount }) => accessCount), [
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10,
      11,
    ]);
    assert.equal(bumps[9].updatedAt, t2.toISOString());
    const claimed = await store.claim(bumps[9], "mine", future);
    assert.ok(claimed);
    const seenDuringClaim = await store.recordAccess(key, t0);
    assert.equal(seenDuringClaim.status, "processing");
    assert.equal(seenDuringClaim.leaseToken, "mine");
    assert.equal(seenDuringClaim.nextProcessAt, t0.toISOString());
    assert.deepEqual(await store.listDue(new Date(), 9), []);

    await store.putTranslation(claimed, {
      ...input,
      content: input.content.repeat(6_000),
    });
    const ready = await store.recordAccess(key, t2);
    assert.equal(ready.accessCount, 13);
    assert.equal(ready.firstAccessedAt, t1.toISOString());
    assert.equal(ready.lastAccessedAt, t2.toISOString());
    assert.equal(ready.status, "ready");
    assert.equal(ready.content, input.content.repeat(6_000));
    assert.equal(ready.sourceHash, input.sourceHash);
    assert.equal(ready.nextProcessAt, refresh.toISOString());
    assert.equal(ready.leaseToken, undefined);
    assert.equal(ready.leaseExpiresAt, undefined);
    assert.equal(ready.lastError, undefined);
    assert.equal(
      (await store.recordAccess({ ...key, type: "curseforge" }, t0))
        .contentType,
      "text/html",
    );
    assert.equal(
      (await store.recordAccess({ ...key, locale: "ru" }, t0)).content,
      undefined,
    );
    assert.equal((await store.get(key))?.content, ready.content);
  } finally {
    close();
  }
});

Deno.test("D1 claim wins once; expired leases can be reclaimed and old owners cannot finalize", async () => {
  const { db, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db);
    const row = await store.recordAccess(key, t0);
    assert.equal(
      await store.claim({ ...row, projectId: "missing" }, "no", future),
      undefined,
    );
    const claims = await Promise.all([
      store.claim(row, "a", future),
      store.claim(row, "b", future),
    ]);
    const active = claims.filter((row) => row !== undefined);
    assert.equal(active.length, 1);
    assert.equal(active[0].status, "processing");
    assert.equal(active[0].leaseExpiresAt, future.toISOString());
    assert.equal(active[0].nextProcessAt, future.toISOString());
    await store.complete(active[0], t1);
    assert.equal(await store.claim(row, "stale", future), undefined);
    const nowPending = await store.get(key);
    assert.equal(nowPending?.status, "pending");
    const expired = await store.claim(nowPending!, "already-expired", t2);
    assert.ok(expired);
    const [due] = await store.listDue(t2, 1);
    const reclaimed = await store.claim(due, "current", future);
    assert.equal(reclaimed?.leaseToken, "current");

    const writers: Array<(row: TranslationRecord) => Promise<void>> = [
      (row) => store.putTranslation(row, input),
      (row) => store.complete(row, t2),
      (row) => store.fail(row, "error", t2),
      (row) => store.stageEdgeSync(row, input),
      (row) => store.completeEdgeSync(row),
      (row) => store.retryEdgeSync(row, t2),
    ];
    for (const write of writers) {
      await assert.rejects(write(expired), /lost its translation lease/);
      await assert.rejects(write(row), /lost its translation lease/);
    }
    assert.deepEqual(await store.get(key), reclaimed);
  } finally {
    close();
  }
});

Deno.test("D1 failure and completion set state from content and failed demand is made due again", async () => {
  const { db, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db);
    const first = await store.recordAccess(key, t0);
    const claim = (record: TranslationRecord, token: string) =>
      store.claim(record, token, future);
    await store.fail((await claim(first, "one"))!, "x".repeat(1_001), t2);
    const failed = await store.get(key);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.lastError, "x".repeat(1_000));
    assert.equal(failed?.leaseToken, undefined);
    assert.equal(failed?.nextProcessAt, t2.toISOString());
    const requeued = await store.recordAccess(key, t1);
    assert.equal(requeued.status, "pending");
    assert.equal(requeued.nextProcessAt, t1.toISOString());
    await store.complete((await claim(requeued, "two"))!, t2);
    const pending = (await store.get(key))!;
    assert.equal(pending.status, "pending");
    assert.equal(pending.lastError, undefined);
    await store.putTranslation((await claim(pending, "three"))!, {
      ...input,
      nextProcessAt: t0,
    });
    await store.fail(
      (await claim((await store.get(key))!, "four"))!,
      "upstream",
      t2,
    );
    const ready = (await store.get(key))!;
    assert.equal(ready.status, "ready");
    assert.equal(ready.lastError, "upstream");
    assert.equal(ready.content, input.content);
    await store.complete((await claim(ready, "five"))!, refresh);
    assert.equal((await store.get(key))?.status, "ready");
    assert.equal((await store.get(key))?.lastError, undefined);
    assert.equal((await store.get(key))?.nextProcessAt, refresh.toISOString());
  } finally {
    close();
  }
});

Deno.test("D1 edge retry preserves the refresh schedule and takes priority in listDue", async () => {
  const { db, sql, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db);
    const seed = (projectId: string, at: Date) =>
      store.recordAccess({ ...key, projectId }, at);
    const edge =
      (await store.claim(await seed("edge", t0), "first-edge", future))!;
    await store.stageEdgeSync(edge, input);
    const staged = (await store.get(edge))!;
    assert.equal(staged.content, input.content);
    assert.equal(staged.sourceHash, input.sourceHash);
    assert.equal(staged.status, "processing");
    assert.equal(staged.nextProcessAt, future.toISOString());
    assert.equal(staged.edgeSyncResumeAt, refresh.toISOString());
    assert.equal(staged.edgeSyncPending, true);
    assert.equal(staged.leaseToken, edge.leaseToken);
    assert.deepEqual(await store.listDue(t2, 1), []);

    await store.retryEdgeSync(edge, t2);
    const retried = (await store.get(edge))!;
    assert.equal(retried.status, "ready");
    assert.equal(retried.nextProcessAt, t2.toISOString());
    assert.equal(retried.edgeSyncResumeAt, refresh.toISOString());
    assert.equal(retried.edgeSyncPending, true);
    assert.equal(retried.leaseToken, undefined);
    assert.equal(retried.leaseExpiresAt, undefined);
    await store.claim(await seed("busy", t0), "busy", future);
    await seed("future", future);
    await seed("cold", t0);
    await seed("popularEarlier", t0);
    await seed("popularEarlier", t2);
    await seed("popularLater", t1);
    await seed("popularLater", t2);
    for (const [id, expiration] of [["emptyLease", ""], ["nullLease", null]]) {
      await seed(id!, t0);
      sql.prepare(
        "UPDATE translations SET status = 'processing', lease_expires_at = ? WHERE project_id = ?",
      )
        .run(expiration, id);
    }
    assert.equal((await store.listDue(t1, 1))[0]?.projectId, "popularEarlier");
    assert.deepEqual(await store.listDue(t2, 0), []);
    const due = await store.listDue(t2, 3);
    assert.deepEqual(due.map((row) => row.projectId), [
      "edge",
      "popularEarlier",
      "popularLater",
    ]);
    assert.deepEqual(
      new Set(
        (await store.listDue(t2, 10)).slice(3).map((row) => row.projectId),
      ),
      new Set(["cold", "emptyLease", "nullLease"]),
    );

    const [thin] = await store.listDue(t2, 1, { omitContent: true });
    assert.deepEqual(thin, { ...due[0], content: undefined });
    const reclaimed = (await store.claim(thin, "retry-edge", future))!;
    assert.ok(reclaimed.content);
    await store.completeEdgeSync(reclaimed);
    const complete = (await store.get(edge))!;
    assert.equal(complete.status, "ready");
    assert.equal(complete.nextProcessAt, refresh.toISOString());
    assert.equal(complete.edgeSyncPending, false);
    assert.equal(complete.edgeSyncResumeAt, undefined);
    assert.equal(complete.leaseToken, undefined);
    const noResume = (await store.claim(
      (await store.get({ ...key, projectId: "cold" }))!,
      "fallback",
      future,
    ))!;
    await store.completeEdgeSync(noResume);
    assert.equal(
      (await store.get(noResume))?.nextProcessAt,
      future.toISOString(),
    );
  } finally {
    close();
  }
});

Deno.test("unchanged staging skips the body binding and preserves concurrent accesses", async () => {
  const { db, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db);
    const row = await store.recordAccess(key, t0);
    const first = (await store.claim(row, "first", future))!;
    const content = "x".repeat(100000);
    await store.putTranslation(first, { ...input, content, nextProcessAt: t1 });
    const current =
      (await store.claim((await store.get(key))!, "second", future))!;
    await store.recordAccess(key, t2);
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      assert.doesNotMatch(sql, /content\s*=/);
      return prepare(sql);
    };
    await store.stageEdgeSync(current, { ...input, content });
    db.prepare = prepare;
    const staged = await store.get(key);
    assert.equal(staged?.content, content);
    assert.equal(staged?.accessCount, 2);
    assert.equal(staged?.edgeSyncPending, true);
    assert.equal(staged?.leaseToken, "second");
    await store.completeEdgeSync(current);
    await assert.rejects(
      store.stageEdgeSync(current, { ...input, content }),
      /lost/,
    );
  } finally {
    close();
  }
});

for (const migrated of [false, true]) {
  Deno.test(`D1 ranked lease probes with 0003=${migrated}`, async () => {
    const { sql, db, close } = openTranslationTestDb();
    try {
      if (migrated) {
        sql.exec(Deno.readTextFileSync(new URL(
          "../apps/api/migrations/0003_translation_candidates.sql",
          import.meta.url,
        )));
      }
      const seed = new D1TranslationStore(db);
      for (const projectId of ["a", "b", "edge", "hot", "cold"]) {
        await seed.recordAccess({ ...key, projectId }, t0);
      }
      sql.exec(`UPDATE translations SET access_count = CASE project_id
        WHEN 'a' THEN 10 WHEN 'b' THEN 9 WHEN 'hot' THEN 8 ELSE 1 END,
        edge_sync_pending = project_id IN ('a','b','edge')`);
      sql.prepare(`UPDATE translations SET status='processing', lease_expires_at=?
        WHERE project_id IN ('a','b')`).run(t1.toISOString());
      let calls = 0;
      const store = new D1TranslationStore({
        ...db,
        prepare(query) {
          calls++;
          const plan = JSON.stringify(sql.prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all(t0.toISOString(), t0.toISOString(), 2));
          if (calls !== 4) assert.match(plan, /COVERING INDEX idx_translation(?:_candidates|s_due)/);
          assert.match(plan, /SEARCH translations USING INTEGER PRIMARY KEY/);
          return db.prepare(query);
        },
      });
      const ids = async (now: Date) =>
        (await store.listDue(now, 2, { omitContent: true })).map((r) => r.projectId);
      assert.deepEqual(await ids(t0), ["edge", "hot"]);
      assert.deepEqual(await ids(t1), ["a", "b"]);
      assert.equal(calls, 2);
      for (let i = 0; i < 34; i++) {
        await seed.recordAccess({ ...key, projectId: `busy${i}` }, t0);
      }
      sql.prepare(`UPDATE translations SET status='processing', lease_expires_at=?,
        edge_sync_pending=1, access_count=50 WHERE project_id LIKE 'busy%'`)
        .run(t1.toISOString());
      assert.deepEqual(await ids(t0), ["edge", "hot"]);
      assert.equal(calls, 4);
    } finally {
      close();
    }
  });
}
