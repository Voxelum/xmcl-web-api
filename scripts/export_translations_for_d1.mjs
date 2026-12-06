import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";

const MAX_STATEMENT_BYTES = 100_000;
const MAX_ROW_BYTES = 2_000_000;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHUNK_STATEMENTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_DATE = "2000-01-01T00:00:00.000Z";
const COLUMNS =
  "locale, type, project_id, content, content_type, source_hash, " +
  "status, access_count, first_accessed_at, last_accessed_at, next_process_at, updated_at";
const FILL_CONTENT =
  "(translations.content IS NULL OR translations.content = '') " +
  "AND excluded.content IS NOT NULL";
// Import into an unbound database before cutover. Replays don't double-count
// imported heat, replace existing content, or disturb in-flight work.
const MERGE = `ON CONFLICT(locale, type, project_id) DO UPDATE SET
  content = CASE WHEN ${FILL_CONTENT} THEN excluded.content ELSE translations.content END,
  content_type = CASE WHEN ${FILL_CONTENT} THEN excluded.content_type ELSE translations.content_type END,
  source_hash = CASE WHEN ${FILL_CONTENT} THEN excluded.source_hash ELSE translations.source_hash END,
  status = CASE WHEN ${FILL_CONTENT} THEN excluded.status ELSE translations.status END,
  next_process_at = CASE WHEN ${FILL_CONTENT} THEN excluded.next_process_at ELSE translations.next_process_at END,
  last_error = CASE WHEN ${FILL_CONTENT} THEN NULL ELSE translations.last_error END,
  access_count = MAX(translations.access_count, excluded.access_count),
  first_accessed_at = CASE
    WHEN translations.first_accessed_at = '${UNKNOWN_DATE}' THEN excluded.first_accessed_at
    WHEN excluded.first_accessed_at = '${UNKNOWN_DATE}' THEN translations.first_accessed_at
    ELSE MIN(translations.first_accessed_at, excluded.first_accessed_at) END,
  last_accessed_at = MAX(translations.last_accessed_at, excluded.last_accessed_at),
  updated_at = MAX(translations.updated_at, excluded.updated_at)
WHERE translations.status != 'processing' AND translations.edge_sync_pending = 0;\n`;

export async function exportTranslations(backupDir, outputDir, {
  asOf = new Date(),
  sqlite,
  maxChunkBytes = DEFAULT_CHUNK_BYTES,
  maxChunkStatements = DEFAULT_CHUNK_STATEMENTS,
} = {}) {
  const asOfIso = asOf.toISOString();
  if (
    !Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1 ||
    !Number.isSafeInteger(maxChunkStatements) || maxChunkStatements < 1
  ) {
    throw new Error("Chunk limits must be positive integers");
  }
  const files = await backupFiles(backupDir);
  if (!files.length) {
    throw new Error(`No translation backup files found in ${backupDir}`);
  }
  const stats = { rows: 0, chunks: 0, rejected: 0, duplicateContent: 0 };
  const requests = new Map();
  for (
    const file of files.filter(({ kind }) =>
      kind === "requests" || kind === "pending"
    )
  ) {
    for await (const doc of documents(file.path)) {
      if (!mergeRequest(requests, doc, file.kind)) stats.rejected++;
    }
  }

  await mkdir(outputDir, { recursive: true });
  if ((await readdir(outputDir)).length) {
    throw new Error(`Output directory must be empty: ${outputDir}`);
  }
  let db;
  let chunk = [];
  let chunkBytes = 0;
  let chunkStatements = 0;
  async function flush() {
    if (!chunk.length) return;
    const sql = chunk.join("");
    const name = `translations-chunk-${
      String(stats.chunks + 1).padStart(4, "0")
    }.sql`;
    if (db) db.exec(`BEGIN;\n${sql}COMMIT;`); // Local verification only.
    await writeFile(join(outputDir, name), sql, { flag: "wx" });
    chunk = [];
    chunkBytes = 0;
    chunkStatements = 0;
    stats.chunks++;
  }
  async function emit(key, translation, request) {
    const statements = rowStatements(
      makeRow(key, translation, request, asOfIso),
    );
    const bytes = statements.reduce(
      (sum, statement) => sum + Buffer.byteLength(statement),
      0,
    );
    if (bytes > maxChunkBytes || statements.length > maxChunkStatements) {
      throw new Error(
        `Translation ${
          key.join(":")
        } cannot fit in a single chunk; increase the chunk limit`,
      );
    }
    if (
      chunkBytes + bytes > maxChunkBytes ||
      chunkStatements + statements.length > maxChunkStatements
    ) {
      await flush();
    }
    chunk.push(...statements);
    chunkBytes += bytes;
    chunkStatements += statements.length;
    stats.rows++;
  }

  try {
    if (sqlite) {
      const schema = await readFile(
        new URL(
          "../apps/api/migrations/0002_translations.sql",
          import.meta.url,
        ),
        "utf8",
      );
      closeSync(openSync(sqlite, "wx"));
      db = new DatabaseSync(sqlite);
      db.exec(schema);
    }
    // Stream content in precedence order so only keys and request counts, not
    // the entire translated corpus, need to stay in memory.
    const seen = new Set();
    for (
      const file of files.filter(({ kind }) =>
        kind === "localized" || kind === "legacy"
      )
    ) {
      for await (const doc of documents(file.path)) {
        const key = translationKey(
          file.locale ?? doc?.locale,
          doc?.type,
          file.kind === "localized" ? doc?._id : doc?.id,
        );
        if (
          !key || bogusId(doc._id) || typeof doc.content !== "string" ||
          !doc.content.trim()
        ) {
          stats.rejected++;
          continue;
        }
        const index = key.join(":");
        if (seen.has(index)) {
          stats.duplicateContent++;
          continue;
        }
        seen.add(index);
        await emit(key, doc, requests.get(index));
        requests.delete(index);
      }
    }
    for (const request of requests.values()) {
      await emit(request.key, undefined, request);
    }
    if (!stats.rows) throw new Error("No valid translation rows found");
    await flush();
    if (db) {
      const count =
        db.prepare("SELECT count(*) AS count FROM translations").get().count;
      if (
        count !== stats.rows ||
        db.prepare("PRAGMA quick_check").get().quick_check !== "ok"
      ) {
        throw new Error(
          `SQLite verification failed (expected ${stats.rows} rows, got ${count})`,
        );
      }
    }
    return stats;
  } finally {
    db?.close();
  }
}

async function backupFiles(dir) {
  const files = [];
  const seen = new Set();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = /^(coturn|xmcl-api)__(.+)\.ndjson(?:\.gz)?$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const [, database, collection] = match;
    const locale = collection.endsWith("_translation")
      ? normalizeLocale(collection.slice(0, -"_translation".length))
      : undefined;
    const kind = locale
      ? "localized"
      : collection === "translated"
      ? "legacy"
      : collection === "translation_requests"
      ? "requests"
      : collection === "pending_translate"
      ? "pending"
      : undefined;
    if (!kind) continue;
    const identity = `${database}__${collection}`;
    if (seen.has(identity)) {
      throw new Error(
        `Both .ndjson and .ndjson.gz are present for ${identity}; keep only one`,
      );
    }
    seen.add(identity);
    files.push({
      path: join(dir, entry.name),
      kind,
      locale,
      rank: (kind === "legacy" ? 2 : 0) + (database === "coturn" ? 0 : 1),
    });
  }
  return files.sort((a, b) =>
    a.rank - b.rank || a.path.localeCompare(b.path, "en")
  );
}

async function* documents(path) {
  const source = createReadStream(path);
  const gzip = path.endsWith(".gz");
  const stream = gzip ? source.pipe(createGunzip()) : source;
  if (gzip) source.on("error", (error) => stream.destroy(error));
  // Split strictly on LF (\n) instead of readline, which also splits on
  // Unicode line/paragraph separators (U+2028/U+2029) valid inside JSON strings.
  const decoder = new TextDecoder("utf-8");
  let remainder = "";
  let lineNumber = 0;
  const parseLine = (raw) => {
    lineNumber++;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) return undefined;
    try {
      return JSON.parse(line);
    } catch (cause) {
      throw new Error(`Invalid JSON in ${path}:${lineNumber}`, { cause });
    }
  };
  try {
    for await (const chunk of stream) {
      remainder += decoder.decode(chunk, { stream: true });
      let start = 0;
      let nl = remainder.indexOf("\n", start);
      while (nl !== -1) {
        const doc = parseLine(remainder.slice(start, nl));
        if (doc !== undefined) yield doc;
        start = nl + 1;
        nl = remainder.indexOf("\n", start);
      }
      if (start > 0) remainder = remainder.slice(start);
    }
    remainder += decoder.decode();
    if (remainder.length > 0) {
      const doc = parseLine(remainder);
      if (doc !== undefined) yield doc;
    }
  } finally {
    stream.destroy();
    if (gzip) source.destroy();
  }
}

function normalizeLocale(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(value)
  ) return;
  try {
    return Intl.getCanonicalLocales(value)[0];
  } catch {
    return undefined;
  }
}

function bogusId(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "test";
}

function translationKey(locale, type, projectId) {
  const lang = normalizeLocale(locale);
  const id = typeof projectId === "string"
    ? projectId.trim()
    : Number.isSafeInteger(projectId) && projectId > 0
    ? String(projectId)
    : "";
  if (
    lang && (type === "modrinth" || type === "curseforge") && !bogusId(id) &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
  ) return [lang, type, id];
}

function dateIso(value) {
  const raw = value?.$date ?? value;
  const input = raw?.$numberLong !== undefined ? Number(raw.$numberLong) : raw;
  const time = typeof input === "string" ? Date.parse(input) : input;
  if (typeof time !== "number" || !Number.isFinite(time)) return;
  const date = new Date(time);
  if (!Number.isNaN(date.getTime())) return date.toISOString();
}

function text(value) {
  return typeof value === "string" && value.length ? value : null;
}

function requestCount(value, fallback) {
  const count = value != null && value !== ""
    ? Number(value?.$numberLong ?? value)
    : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : fallback;
}

function minDate(a, b) {
  return !a || (b && b < a) ? b : a;
}

function maxDate(a, b) {
  return !a || (b && b > a) ? b : a;
}

function mergeRequest(requests, doc, kind) {
  if (!doc || typeof doc !== "object" || bogusId(doc._id)) return false;
  function entry(key) {
    const index = key.join(":");
    if (!requests.has(index)) requests.set(index, { key });
    return requests.get(index);
  }
  if (kind === "pending") {
    const key = translationKey(doc.locale, doc.type, doc.id);
    if (!key) return false;
    entry(key).pending = true;
    return true;
  }
  if (doc.lang != null || doc.status != null || doc.requestCount != null) {
    const key = translationKey(doc.lang, doc.type, doc.projectId);
    if (!key) return false;
    const request = entry(key);
    const updated = dateIso(doc.updatedAt);
    const first = dateIso(doc.firstRequestedAt) ?? dateIso(doc.createdAt);
    const last = dateIso(doc.lastRequestedAt);
    request.modernCount = Math.max(
      request.modernCount ?? 0,
      requestCount(doc.requestCount, 1),
    );
    request.first = minDate(request.first, first ?? last ?? updated);
    request.last = maxDate(request.last, last ?? updated ?? first);
    request.updated = maxDate(request.updated, updated ?? last ?? first);
    const stateAt = updated ?? last ?? first ?? UNKNOWN_DATE;
    if (!request.modern || request.modern.stateAt < stateAt) {
      request.modern = {
        stateAt,
        sourceHash: text(doc.bodyHash),
        contentType: doc.contentType,
        status: doc.status,
        notBefore: dateIso(doc.notBefore),
      };
    }
    return true;
  }
  if (!doc.langs || typeof doc.langs !== "object" || Array.isArray(doc.langs)) {
    return false;
  }
  const last = dateIso(doc.lastAccess);
  let accepted = false;
  for (const [locale, value] of Object.entries(doc.langs)) {
    const key = translationKey(locale, doc.type, doc.projectId);
    const count = requestCount(value, 0);
    if (!key || count === 0) continue;
    const request = entry(key);
    request.legacyCount = Math.max(request.legacyCount ?? 0, count);
    request.first = minDate(request.first, last);
    request.last = maxDate(request.last, last);
    request.updated = maxDate(request.updated, last);
    accepted = true;
  }
  return accepted;
}

function makeRow(key, translation, request, asOf) {
  const content = translation?.content ?? null;
  const modern = request?.modern;
  const sourceHash = text(
    translation ? translation.bodyHash : modern?.sourceHash,
  );
  const candidateType = translation?.contentType ?? modern?.contentType;
  const contentType =
    candidateType === "text/html" || candidateType === "text/markdown"
      ? candidateType
      : key[1] === "curseforge"
      ? "text/html"
      : "text/markdown";
  const needsWork = !content || request?.pending || (modern &&
    (modern.status !== "succeeded" ||
      (modern.sourceHash && modern.sourceHash !== sourceHash)));
  const status = content
    ? "ready"
    : request?.pending
    ? "pending"
    : modern?.status === "failed"
    ? "failed"
    : "pending";
  // Disperse refreshes for cached content over a day, not all at cutover.
  const offset =
    createHash("sha256").update(key.join(":")).digest().readUInt32BE() % DAY_MS;
  const next = needsWork
    ? maxDate(asOf, modern?.notBefore)
    : new Date(Date.parse(asOf) + offset).toISOString();
  const count = Math.min(
    Number.MAX_SAFE_INTEGER,
    (request?.legacyCount ?? 0) + (request?.modernCount ?? 0),
  );
  const first = request?.first ?? UNKNOWN_DATE;
  const last = request?.last ?? first;
  return [
    ...key,
    content,
    contentType,
    sourceHash,
    status,
    Math.max(1, count),
    first,
    last,
    next,
    request?.updated ?? last,
  ];
}

function literal(value) {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  // SQLite's SQL parser cannot take inline NUL bytes even inside quotes.
  if (value.includes("\0")) {
    return `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`;
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function rowStatements(row) {
  const prefix = `INSERT INTO translations (${COLUMNS}) VALUES (`;
  const values = row.map(literal);
  const insert = () => `${prefix}${values.join(", ")})\n${MERGE}`;
  const label = row.slice(0, 3).join(":");
  const rowBytes = row.reduce(
    (sum, value) =>
      sum + (typeof value === "string" ? Buffer.byteLength(value) : 8),
    128,
  );
  if (rowBytes > MAX_ROW_BYTES) {
    throw new Error(`Translation ${label} exceeds D1's 2 MB row limit`);
  }
  const direct = insert();
  if (Buffer.byteLength(direct) <= MAX_STATEMENT_BYTES) return [direct];
  if (!row[3]) {
    throw new Error(
      `Translation metadata exceeds D1's SQL statement limit: ${label}`,
    );
  }

  // Spill oversized literals into bounded, replayable statements. Store
  // temporary parts under a content-addressed key, then publish the full
  // translation in one upsert. A partial import cannot expose partial text.
  const importKey = literal(
    createHash("sha256").update(label).update("\0").update(row[3]).digest(
      "hex",
    ),
  );
  const table = "_translation_import_parts";
  const statements = [`CREATE TABLE IF NOT EXISTS ${table} (
  import_key TEXT NOT NULL, part INTEGER NOT NULL, content TEXT NOT NULL,
  PRIMARY KEY (import_key, part)
);\n`];
  for (let start = 0, part = 0; start < row[3].length; part++) {
    // At most 72 KB even when encoded as UTF-8 hex. Don't split surrogate pairs.
    let end = Math.min(start + 12_000, row[3].length);
    if (
      end < row[3].length && /[\uDC00-\uDFFF]/.test(row[3][end]) &&
      /[\uD800-\uDBFF]/.test(row[3][end - 1])
    ) end--;
    statements.push(
      `INSERT INTO ${table} VALUES (${importKey}, ${part}, ${
        literal(row[3].slice(start, end))
      })
ON CONFLICT(import_key, part) DO UPDATE SET content = excluded.content;\n`,
    );
    start = end;
  }
  values[3] =
    `(SELECT group_concat(content, '' ORDER BY part) FROM ${table} WHERE import_key = ${importKey})`;
  statements.push(
    insert(),
    `DELETE FROM ${table} WHERE import_key = ${importKey};\n`,
  );
  if (
    statements.some((statement) =>
      Buffer.byteLength(statement) > MAX_STATEMENT_BYTES
    )
  ) {
    throw new Error(
      `Translation metadata exceeds D1's SQL statement limit: ${label}`,
    );
  }
  return statements;
}

async function main([backupDir, outputDir, ...flags]) {
  if (!backupDir || !outputDir || backupDir === "--help") {
    console.log(
      "Usage: node scripts/export_translations_for_d1.mjs <backup-dir> <empty-output-dir> [--sqlite <new-db-path>] [--as-of <ISO timestamp>]",
    );
    return backupDir === "--help" ? 0 : 1;
  }
  const options = {};
  while (flags.length) {
    const [flag, value] = flags.splice(0, 2);
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    if (flag === "--sqlite") options.sqlite = value;
    else if (flag === "--as-of") options.asOf = new Date(value);
    else throw new Error(`Unknown argument: ${flag}`);
  }
  const stats = await exportTranslations(backupDir, outputDir, options);
  console.log(JSON.stringify(stats));
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
