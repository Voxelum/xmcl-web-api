import type { D1Database } from "./cloudflare/types.ts";
import type {
  TranslationContentType,
  TranslationKey,
  TranslationRecord,
  TranslationStore,
} from "./translationStore.ts";

type TranslationInput = Parameters<TranslationStore["putTranslation"]>[1];

interface TranslationRow {
  locale: string;
  type: TranslationKey["type"];
  project_id: string;
  content: string | null;
  content_type: TranslationContentType;
  source_hash: string | null;
  status: TranslationRecord["status"];
  access_count: number;
  first_accessed_at: string;
  last_accessed_at: string;
  next_process_at: string;
  updated_at: string;
  last_error: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  edge_sync_pending: number;
  edge_sync_resume_at: string | null;
}

const MATCH_KEY = "locale = ? AND type = ? AND project_id = ?";
const HAS_CONTENT = "content IS NOT NULL AND content != ''";
const LEASE_AVAILABLE = "(status != 'processing' OR lease_expires_at IS NULL " +
  "OR lease_expires_at = '' OR lease_expires_at <= ?)";
const CLEAR_LEASE = "lease_token = NULL, lease_expires_at = NULL";

export class D1TranslationStore implements TranslationStore {
  constructor(
    private readonly db: D1Database,
    private readonly strictLease = false,
  ) {}

  async get(key: TranslationKey): Promise<TranslationRecord | undefined> {
    const row = await this.db.prepare(
      `SELECT * FROM translations WHERE ${MATCH_KEY}`,
    )
      .bind(...keyValues(key)).first<TranslationRow>();
    return row ? fromRow(row) : undefined;
  }

  async recordAccess(
    key: TranslationKey,
    now = new Date(),
  ): Promise<TranslationRecord> {
    return fromRow(await this.upsertAccess<TranslationRow>(key, now, "*"));
  }

  // HTTP callers only need confirmation, not another copy of the translation.
  async noteAccess(key: TranslationKey): Promise<void> {
    await this.upsertAccess<{ ok: number }>(key, new Date(), "1 AS ok");
  }

  private async upsertAccess<T>(
    key: TranslationKey,
    now: Date,
    projection: "*" | "1 AS ok",
  ): Promise<T> {
    const timestamp = now.toISOString();
    const row = await this.db.prepare(`
      INSERT INTO translations (
        locale, type, project_id, content_type, status,
        first_accessed_at, last_accessed_at, next_process_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      ON CONFLICT (locale, type, project_id) DO UPDATE SET
        access_count = access_count + 1,
        last_accessed_at = excluded.last_accessed_at,
        updated_at = excluded.updated_at,
        status = CASE WHEN status = 'processing' OR (${HAS_CONTENT})
          THEN status ELSE 'pending' END,
        next_process_at = CASE WHEN ${HAS_CONTENT}
          THEN next_process_at ELSE MIN(next_process_at, excluded.next_process_at) END
      RETURNING ${projection}
    `).bind(
      ...keyValues(key),
      key.type === "modrinth" ? "text/markdown" : "text/html",
      timestamp,
      timestamp,
      timestamp,
      timestamp,
    ).first<T>();
    if (!row) {
      throw new Error("D1 translation access upsert did not return a row");
    }
    return row;
  }

  async listDue(
    now: Date,
    limit: number,
    options?: { omitContent?: boolean },
  ): Promise<TranslationRecord[]> {
    if (limit <= 0) return [];
    const timestamp = now.toISOString();
    // The sweep reads content only from claim RETURNING *, after winning the lease.
    const projection = options?.omitContent
      ? `locale, type, project_id, NULL AS content, content_type, source_hash,
         status, access_count, first_accessed_at, last_accessed_at, next_process_at,
         updated_at, last_error, lease_token, lease_expires_at, edge_sync_pending,
         edge_sync_resume_at`
      : "*";
    // Keep the top-K sort bounded even with a full batch of active leases.
    // Only rerank with the full predicate if the probe cannot fill the batch.
    const probe = limit + 32;
    const { results: candidates } = await this.db.prepare(`
      SELECT ${projection}, ${LEASE_AVAILABLE} AS available FROM translations
      WHERE rowid IN (
        SELECT rowid FROM translations WHERE next_process_at <= ?
        ORDER BY edge_sync_pending DESC, access_count DESC, next_process_at ASC
        LIMIT ?
      )
      ORDER BY edge_sync_pending DESC, access_count DESC, next_process_at ASC
    `).bind(timestamp, timestamp, probe).all<
      TranslationRow & { available: number }
    >();
    const eligible = candidates.filter((row) => row.available);
    if (eligible.length >= limit || candidates.length < probe) {
      return eligible.slice(0, limit).map(fromRow);
    }
    const { results } = await this.db.prepare(`
      SELECT ${projection} FROM translations
      WHERE rowid IN (
        SELECT rowid FROM translations
        WHERE next_process_at <= ? AND ${LEASE_AVAILABLE}
        ORDER BY edge_sync_pending DESC, access_count DESC, next_process_at ASC
        LIMIT ?
      )
      ORDER BY edge_sync_pending DESC, access_count DESC, next_process_at ASC
    `).bind(timestamp, timestamp, limit).all<TranslationRow>();
    return results.map(fromRow);
  }

  async claim(
    record: TranslationRecord,
    leaseToken: string,
    leaseExpiresAt: Date,
  ): Promise<TranslationRecord | undefined> {
    const expires = leaseExpiresAt.toISOString();
    const now = new Date().toISOString();
    // RETURNING reports the row from this update, not a later lease owner's row.
    const row = await this.db.prepare(`
      UPDATE translations SET
        status = 'processing', lease_token = ?, lease_expires_at = ?,
        next_process_at = ?, updated_at = ?
      WHERE ${MATCH_KEY} AND ${LEASE_AVAILABLE} AND next_process_at = ?
      RETURNING *
    `).bind(
      leaseToken,
      expires,
      expires,
      now,
      ...keyValues(record),
      now,
      record.nextProcessAt,
    ).first<TranslationRow>();
    return row ? fromRow(row) : undefined;
  }

  putTranslation(
    record: TranslationRecord,
    input: TranslationInput,
  ): Promise<void> {
    return this.updateLeaseOwned(
      record,
      "write translation",
      `
      content = ?, content_type = ?, source_hash = ?, status = 'ready',
      next_process_at = ?, last_error = NULL, ${CLEAR_LEASE}
    `,
      input.content,
      input.contentType,
      input.sourceHash,
      input.nextProcessAt.toISOString(),
    );
  }

  complete(record: TranslationRecord, nextProcessAt: Date): Promise<void> {
    return this.updateLeaseOwned(
      record,
      "complete",
      `
      status = CASE WHEN ${HAS_CONTENT} THEN 'ready' ELSE 'pending' END,
      next_process_at = ?, last_error = NULL, ${CLEAR_LEASE}
    `,
      nextProcessAt.toISOString(),
    );
  }

  fail(
    record: TranslationRecord,
    error: string,
    nextProcessAt: Date,
  ): Promise<void> {
    return this.updateLeaseOwned(
      record,
      "fail",
      `
      status = CASE WHEN ${HAS_CONTENT} THEN 'ready' ELSE 'failed' END,
      last_error = ?, next_process_at = ?, ${CLEAR_LEASE}
    `,
      error.slice(0, 1_000),
      nextProcessAt.toISOString(),
    );
  }

  stageEdgeSync(
    record: TranslationRecord,
    input: TranslationInput,
  ): Promise<void> {
    // The lease owner already read these bytes from RETURNING. Access
    // increments cannot change content; avoid rebinding large descriptions.
    if (
      record.content === input.content &&
      record.contentType === input.contentType &&
      record.sourceHash === input.sourceHash
    ) {
      return this.updateLeaseOwned(
        record,
        "stage unchanged edge sync",
        "edge_sync_pending = 1, edge_sync_resume_at = ?, last_error = NULL",
        input.nextProcessAt.toISOString(),
      );
    }
    // Keep the processing lease and its schedule, like Azure Table. The owner
    // still has to finalize the KV write, or another sweep can recover at expiry.
    return this.updateLeaseOwned(
      record,
      "stage edge sync",
      `
      content = ?, content_type = ?, source_hash = ?, edge_sync_pending = 1,
      edge_sync_resume_at = ?, last_error = NULL
    `,
      input.content,
      input.contentType,
      input.sourceHash,
      input.nextProcessAt.toISOString(),
    );
  }

  completeEdgeSync(record: TranslationRecord): Promise<void> {
    return this.updateLeaseOwned(
      record,
      "complete edge sync",
      `
      status = 'ready', next_process_at = COALESCE(NULLIF(edge_sync_resume_at, ''), next_process_at),
      edge_sync_pending = 0, edge_sync_resume_at = NULL, ${CLEAR_LEASE}
    `,
    );
  }

  retryEdgeSync(record: TranslationRecord, retryAt: Date): Promise<void> {
    return this.updateLeaseOwned(
      record,
      "retry edge sync",
      `
      status = 'ready', next_process_at = ?, edge_sync_pending = 1, ${CLEAR_LEASE}
    `,
      retryAt.toISOString(),
    );
  }

  private async updateLeaseOwned(
    record: TranslationRecord,
    operation: string,
    assignments: string,
    ...values: string[]
  ): Promise<void> {
    const lostLease = () =>
      new Error(`D1 ${operation} lost its translation lease`);
    if (!record.leaseToken) throw lostLease();
    const { success, meta } = await this.db.prepare(`
      UPDATE translations SET ${assignments}, updated_at = ?
      WHERE ${MATCH_KEY} AND status = 'processing' AND lease_token = ?
      ${
      this.strictLease
        ? `AND julianday(lease_expires_at) > julianday('now') AND source_hash IS ?`
        : ""
    }
    `).bind(
      ...values,
      new Date().toISOString(),
      ...keyValues(record),
      record.leaseToken,
      ...(this.strictLease ? [record.sourceHash ?? null] : []),
    ).run();
    if (!success) throw new Error(`D1 ${operation} failed`);
    if (meta?.changes !== 1) throw lostLease();
  }
}

function keyValues({ locale, type, projectId }: TranslationKey) {
  return [locale, type, projectId];
}

function fromRow(row: TranslationRow): TranslationRecord {
  return {
    locale: row.locale,
    type: row.type,
    projectId: row.project_id,
    content: row.content ?? undefined,
    contentType: row.content_type,
    sourceHash: row.source_hash ?? undefined,
    status: row.status,
    accessCount: row.access_count,
    firstAccessedAt: row.first_accessed_at,
    lastAccessedAt: row.last_accessed_at,
    nextProcessAt: row.next_process_at,
    updatedAt: row.updated_at,
    lastError: row.last_error ?? undefined,
    leaseToken: row.lease_token ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    edgeSyncPending: row.edge_sync_pending === 1,
    edgeSyncResumeAt: row.edge_sync_resume_at ?? undefined,
  };
}
