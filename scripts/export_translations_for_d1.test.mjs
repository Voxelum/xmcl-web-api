import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { exportTranslations } from "./export_translations_for_d1.mjs";

const asOf = new Date("2026-07-31T00:00:00.000Z");
const recent = "2026-07-29T00:20:00.000Z";
const first = "2026-07-25T00:00:00.000Z";
const backoff = "2026-08-01T00:00:00.000Z";

async function directories(t) {
  const root = await mkdtemp(join(tmpdir(), "xmcl-d1-export-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const backup = join(root, "backup");
  await mkdir(backup);
  return {
    backup,
    output: join(root, "chunks"),
    sqlite: join(root, "verify.sqlite"),
  };
}

async function docs(dir, name, rows) {
  const text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(
    join(dir, name),
    name.endsWith(".gz") ? gzipSync(text) : text,
  );
}

function get(db, locale, type, id) {
  return db.prepare(
    "SELECT * FROM translations WHERE locale = ? AND type = ? AND project_id = ?",
  )
    .get(locale, type, id);
}

function hex(content) {
  return Buffer.from(content).toString("hex").toUpperCase();
}

const mod = { type: "modrinth" };
const cf = { type: "curseforge" };

test("exports both request shapes, all collection kinds, deterministic precedence, and idempotent chunks", async (t) => {
  const { backup, output, sqlite } = await directories(t);
  const escaped = "It's a 'quote';\n\r\nтест\0after NUL '; -- ";
  const escapedText =
    "It's a 'quote';\n-- inside the description\n\nsecond paragraph";
  await docs(backup, "coturn__zh-CN_translation.ndjson.gz", [
    { ...mod, _id: "ProjectA", content: escaped, bodyHash: "a's hash" },
    { ...mod, _id: "test", content: "discard" },
    { ...mod, _id: "bad/path", content: "discard" },
    { ...mod, _id: "Empty", content: " \n" },
    { _id: "BadType", type: "other", content: "discard" },
    null,
  ]);
  await docs(backup, "xmcl-api__zh-CN_translation.ndjson", [
    { ...mod, _id: "ProjectA", content: "secondary copy" },
    { ...mod, _id: "Secondary", content: escapedText },
  ]);
  await docs(backup, "coturn__translated.ndjson.gz", [
    { ...mod, id: "ProjectA", locale: "zh-cn", content: "legacy copy" },
    { ...mod, id: "Secondary", locale: "zh-CN", content: "secondary legacy" },
    { ...cf, id: "1234", locale: "zh-CN", content: "legacy only" },
    { ...cf, id: "1234", locale: "zh-CN", content: "duplicate legacy" },
    { ...mod, id: "TestLocale", locale: null, content: "discard" },
    {
      ...mod,
      id: "ElseValid",
      _id: "test",
      locale: "zh-CN",
      content: "discard",
    },
  ]);
  await docs(backup, "coturn__translation_requests.ndjson.gz", [
    {
      ...mod,
      _id: "modrinth:ProjectA",
      count: 120,
      langs: { "zh-CN": 10, ru: 3, "bad!": 7 },
      projectId: "ProjectA",
      lastAccess: "2026-07-28T00:00:00Z",
    },
    {
      ...mod,
      _id: "modrinth:ProjectA",
      count: 120,
      langs: { "zh-cn": 9 },
      projectId: "ProjectA",
      lastAccess: first,
    },
    {
      ...mod,
      _id: "zh-CN:modrinth:ProjectA",
      lang: "zh-cn",
      projectId: "ProjectA",
      status: "pending",
      requestCount: 5,
      bodyHash: "new hash",
      firstRequestedAt: first,
      lastRequestedAt: recent,
      updatedAt: recent,
      notBefore: backoff,
    },
    {
      ...mod,
      _id: "zh-CN:modrinth:ProjectA",
      lang: "zh-CN",
      projectId: "ProjectA",
      status: "succeeded",
      requestCount: 2,
      updatedAt: first,
    },
    {
      ...cf,
      lang: "ru",
      projectId: 1578,
      status: "failed",
      requestCount: { $numberLong: "5" },
      firstRequestedAt: { $date: first },
      lastRequestedAt: { $date: { $numberLong: String(Date.parse(recent)) } },
      notBefore: backoff,
      bodyHash: "failed hash",
    },
    {
      ...mod,
      lang: "ru",
      projectId: "Retry",
      status: "succeeded",
      requestCount: 4,
    },
    { ...mod, lang: null, projectId: "BadLocale", status: "pending" },
  ]);
  await docs(backup, "coturn__pending_translate.ndjson", [
    { ...mod, locale: "ru", id: "Retry" },
    { ...mod, locale: "ru", id: "PendingOnly" },
  ]);
  await docs(backup, "xmcl-api__ru_translation.ndjson", [
    { ...mod, _id: "1234", content: "not confused with CurseForge" },
  ]);
  await writeFile(join(backup, "unrelated.ndjson"), "not JSON");

  const stats = await exportTranslations(backup, output, {
    asOf,
    sqlite,
    maxChunkStatements: 2,
  });
  assert.deepEqual(stats, {
    rows: 8,
    chunks: 4,
    rejected: 8,
    duplicateContent: 4,
  });

  const chunkFiles = await readdir(output);
  assert.equal(chunkFiles.length, 4);
  const db = new DatabaseSync(sqlite);
  try {
    const project = get(db, "zh-CN", "modrinth", "ProjectA");
    const { encoded } = db.prepare(
      "SELECT hex(CAST(content AS BLOB)) AS encoded FROM translations WHERE locale = 'zh-CN' AND project_id = 'ProjectA'",
    ).get();
    assert.equal(encoded, hex(escaped));
    assert.equal(project.source_hash, "a's hash");
    assert.equal(project.access_count, 15);
    assert.equal(project.first_accessed_at, first);
    assert.equal(project.last_accessed_at, recent);
    assert.equal(project.updated_at, recent);
    assert.equal(project.next_process_at, backoff);
    assert.equal(project.status, "ready");
    const secondary = get(db, "zh-CN", "modrinth", "Secondary");
    assert.equal(secondary.content, escapedText);
    assert.ok(
      secondary.next_process_at >= asOf.toISOString() &&
        secondary.next_process_at < "2026-08-01",
    );
    assert.equal(
      get(db, "zh-CN", "curseforge", "1234").content_type,
      "text/html",
    );
    assert.equal(get(db, "zh-CN", "curseforge", "1234").content, "legacy only");
    assert.equal(
      get(db, "ru", "modrinth", "1234").content,
      "not confused with CurseForge",
    );
    const failed = get(db, "ru", "curseforge", "1578");
    assert.equal(failed.status, "failed");
    assert.equal(failed.access_count, 5);
    assert.equal(failed.content, null);
    assert.equal(failed.source_hash, "failed hash");
    assert.equal(failed.first_accessed_at, first);
    assert.equal(failed.last_accessed_at, recent);
    assert.equal(failed.next_process_at, backoff);
    assert.equal(get(db, "ru", "modrinth", "ProjectA").access_count, 3);
    assert.equal(get(db, "ru", "modrinth", "Retry").status, "pending");
    assert.equal(get(db, "ru", "modrinth", "PendingOnly").access_count, 1);
    assert.equal(
      get(db, "ru", "modrinth", "PendingOnly").next_process_at,
      asOf.toISOString(),
    );

    db.exec(
      "UPDATE translations SET access_count = 30, content = 'live', next_process_at = '2099' WHERE locale = 'zh-CN' AND project_id = 'ProjectA';",
    );
    db.exec(
      "UPDATE translations SET status = 'processing', lease_token = 'worker', access_count = 1 WHERE project_id = 'Retry';",
    );
    for (const name of chunkFiles.sort()) {
      const sql = await readFile(join(output, name), "utf8");
      assert.doesNotMatch(sql, /\b(BEGIN|COMMIT)\b/);
      assert.equal((sql.match(/^INSERT INTO translations/gm) ?? []).length, 2);
      db.exec(sql);
    }
    const live = get(db, "zh-CN", "modrinth", "ProjectA");
    assert.equal(live.content, "live");
    assert.equal(live.access_count, 30);
    assert.equal(live.next_process_at, "2099");
    assert.equal(get(db, "ru", "modrinth", "Retry").lease_token, "worker");
    assert.equal(get(db, "ru", "modrinth", "Retry").access_count, 1);
    assert.equal(get(db, "zh-CN", "modrinth", "Secondary").access_count, 1);
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM translations").get().count,
      stats.rows,
    );
  } finally {
    db.close();
  }
});

test("bounds chunks and reconstructs large Unicode/NUL translations with SQLite", async (t) => {
  const { backup, output, sqlite } = await directories(t);
  const large = "a".repeat(11_999) + "𠮷'\0;\n世界".repeat(13_000);
  await docs(backup, "coturn__ru_translation.ndjson.gz", [
    { ...mod, _id: "big", content: large },
    ...Array.from(
      { length: 4 },
      (_, i) => ({ ...mod, _id: `small${i}`, content: "à".repeat(25_000) }),
    ),
  ]);
  const maxChunkBytes = 425_000;
  const stats = await exportTranslations(backup, output, {
    asOf,
    sqlite,
    maxChunkBytes,
  });
  assert.equal(stats.rows, 5);
  assert.ok(stats.chunks > 1);
  let partStatements = 0;
  for (const name of await readdir(output)) {
    const sql = await readFile(join(output, name), "utf8");
    assert.ok(Buffer.byteLength(sql) <= maxChunkBytes);
    const parts = sql.match(
      /^INSERT INTO _translation_import_parts.+\nON CONFLICT\(import_key, part\).+;$/gm,
    ) ?? [];
    assert.ok(parts.every((part) => Buffer.byteLength(part) < 100_000));
    partStatements += parts.length;
  }
  assert.ok(partStatements > 1);
  const db = new DatabaseSync(sqlite);
  try {
    const { encoded } = db.prepare(
      "SELECT hex(CAST(content AS BLOB)) AS encoded FROM translations WHERE project_id = 'big'",
    ).get();
    assert.equal(encoded, hex(large));
    assert.equal(
      db.prepare("SELECT count(*) AS remaining FROM _translation_import_parts")
        .get().remaining,
      0,
    );
  } finally {
    db.close();
  }
});

test("reports malformed backup lines, refuses ambiguous inputs, oversized rows, and output reuse", async (t) => {
  const { backup, output, sqlite } = await directories(t);
  const file = join(backup, "coturn__ru_translation.ndjson");
  await writeFile(file, "\n{broken\n");
  await assert.rejects(
    exportTranslations(backup, output, { asOf }),
    /coturn__ru_translation.ndjson:2/,
  );
  await docs(backup, "coturn__ru_translation.ndjson.gz", []);
  await assert.rejects(
    exportTranslations(backup, output),
    /Both .ndjson and .ndjson.gz/,
  );
  await rm(join(backup, "coturn__ru_translation.ndjson.gz"));
  await docs(backup, "coturn__ru_translation.ndjson", [{
    ...mod,
    _id: "too-big",
    content: "x".repeat(2_000_000),
  }]);
  await assert.rejects(
    exportTranslations(backup, output),
    /ru:modrinth:too-big exceeds D1's 2 MB row limit/,
  );
  await docs(backup, "coturn__ru_translation.ndjson", [{
    ...mod,
    _id: "valid",
    content: "text\u2028line-sep\u2029para-sep",
  }]);
  await writeFile(sqlite, "existing db placeholder");
  await assert.rejects(exportTranslations(backup, output, { sqlite }), {
    code: "EEXIST",
  });
  assert.equal(await readFile(sqlite, "utf8"), "existing db placeholder");
  await exportTranslations(backup, output);
  await assert.rejects(
    exportTranslations(backup, output),
    /Output directory must be empty/,
  );
});
