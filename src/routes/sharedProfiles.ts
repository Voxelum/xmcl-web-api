import { Hono } from "hono";
import type { Context } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError, jsonBody } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import type { D1Database } from "../cloudflare/types.ts";
import type { MongoCollection } from "../db.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";

export interface SharedProfileRuntime {
  minecraft: string;
  forge?: string;
  neoForged?: string;
  fabricLoader?: string;
  quiltLoader?: string;
  optifine?: string;
  labyMod?: string;
}

export type SharedProfileModEntry =
  | { modrinth: { projectId: string; versionId: string } }
  | { curseforge: { projectId: number; fileId: number } };

export interface SharedProfileRecord {
  _id: string;
  ownerAccountId: string;
  name: string;
  revision: number;
  runtime: SharedProfileRuntime;
  mods: SharedProfileModEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface SharedProfileSummaryRecord {
  _id: string;
  ownerAccountId: string;
  name: string;
  revision: number;
  runtime: SharedProfileRuntime;
  modCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SharedProfileResponse {
  id: string;
  url: string;
  name: string;
  revision: number;
  runtime: SharedProfileRuntime;
  mods: SharedProfileModEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface SharedProfileSummaryResponse {
  id: string;
  url: string;
  name: string;
  revision: number;
  runtime: SharedProfileRuntime;
  modCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SharedProfileListResponse {
  profiles: SharedProfileSummaryResponse[];
  limit: number;
}

export interface SharedProfileInput {
  name: string;
  runtime: SharedProfileRuntime;
  mods: SharedProfileModEntry[];
}

export interface SharedProfileStore {
  getById(id: string): Promise<SharedProfileRecord | null>;
  listByOwner(ownerAccountId: string): Promise<SharedProfileSummaryRecord[]>;
  countByOwner(ownerAccountId: string): Promise<number>;
  insert(record: SharedProfileRecord): Promise<void>;
  replace(record: SharedProfileRecord): Promise<void>;
  deleteById(id: string): Promise<void>;
}

export interface SharedProfileRouteOptions {
  maxProfilesPerAccount?: number;
  publicOrigin?: string;
  now?: () => string;
  generateId?: () => string;
  store?: SharedProfileStore;
}

export const SHARED_PROFILES_COLLECTION = "shared_profiles";
export const DEFAULT_MAX_PROFILES_PER_ACCOUNT = 20;
export const MAX_PROFILE_MODS = 1000;

const PROFILE_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;
const OPTIONAL_RUNTIME_KEYS = [
  "forge",
  "neoForged",
  "fabricLoader",
  "quiltLoader",
  "optifine",
  "labyMod",
] as const;

interface D1ProfileRow {
  id: string;
  owner_account_id: string;
  name: string;
  revision: number;
  runtime_json: string;
  mods_json: string;
  mod_count: number;
  created_at: string;
  updated_at: string;
}

interface D1ProfileSummaryRow {
  id: string;
  owner_account_id: string;
  name: string;
  revision: number;
  runtime_json: string;
  mod_count: number;
  created_at: string;
  updated_at: string;
}

export class D1SharedProfileStore implements SharedProfileStore {
  constructor(private readonly db: D1Database) {}

  async getById(id: string): Promise<SharedProfileRecord | null> {
    const row = await this.db
      .prepare(
        "SELECT id, owner_account_id, name, revision, runtime_json, mods_json, mod_count, created_at, updated_at FROM shared_profiles WHERE id = ?1",
      )
      .bind(id)
      .first<D1ProfileRow>();
    if (!row) return null;
    return {
      _id: row.id,
      ownerAccountId: row.owner_account_id,
      name: row.name,
      revision: Number(row.revision),
      runtime: JSON.parse(row.runtime_json) as SharedProfileRuntime,
      mods: JSON.parse(row.mods_json) as SharedProfileModEntry[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listByOwner(
    ownerAccountId: string,
  ): Promise<SharedProfileSummaryRecord[]> {
    const { results } = await this.db
      .prepare(
        "SELECT id, owner_account_id, name, revision, runtime_json, mod_count, created_at, updated_at FROM shared_profiles WHERE owner_account_id = ?1 ORDER BY updated_at DESC",
      )
      .bind(ownerAccountId)
      .all<D1ProfileSummaryRow>();
    return results.map((row) => ({
      _id: row.id,
      ownerAccountId: row.owner_account_id,
      name: row.name,
      revision: Number(row.revision),
      runtime: JSON.parse(row.runtime_json) as SharedProfileRuntime,
      modCount: Number(row.mod_count),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async countByOwner(ownerAccountId: string): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM shared_profiles WHERE owner_account_id = ?1",
      )
      .bind(ownerAccountId)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  async insert(record: SharedProfileRecord): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO shared_profiles (id, owner_account_id, name, revision, runtime_json, mods_json, mod_count, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      )
      .bind(
        record._id,
        record.ownerAccountId,
        record.name,
        record.revision,
        JSON.stringify(record.runtime),
        JSON.stringify(record.mods),
        record.mods.length,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async replace(record: SharedProfileRecord): Promise<void> {
    await this.db
      .prepare(
        "UPDATE shared_profiles SET name = ?2, revision = ?3, runtime_json = ?4, mods_json = ?5, mod_count = ?6, updated_at = ?7 WHERE id = ?1",
      )
      .bind(
        record._id,
        record.name,
        record.revision,
        JSON.stringify(record.runtime),
        JSON.stringify(record.mods),
        record.mods.length,
        record.updatedAt,
      )
      .run();
  }

  async deleteById(id: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM shared_profiles WHERE id = ?1")
      .bind(id)
      .run();
  }
}

export class MongoSharedProfileStore implements SharedProfileStore {
  constructor(private readonly collection: MongoCollection) {}

  async getById(id: string): Promise<SharedProfileRecord | null> {
    const doc = await this.collection.findOne({ _id: id }) as
      | SharedProfileRecord
      | null
      | undefined;
    return doc ?? null;
  }

  async listByOwner(
    ownerAccountId: string,
  ): Promise<SharedProfileSummaryRecord[]> {
    if (!this.collection.find) return [];
    const cursor = this.collection.find({ ownerAccountId });
    const docs = (cursor.sort
      ? await cursor.sort({ updatedAt: -1 }).toArray()
      : await cursor.toArray()) as SharedProfileRecord[];
    return docs
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((doc) => ({
        _id: doc._id,
        ownerAccountId: doc.ownerAccountId,
        name: doc.name,
        revision: doc.revision,
        runtime: doc.runtime,
        modCount: Array.isArray(doc.mods) ? doc.mods.length : 0,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      }));
  }

  async countByOwner(ownerAccountId: string): Promise<number> {
    if (this.collection.countDocuments) {
      return await this.collection.countDocuments({ ownerAccountId });
    }
    const items = await this.listByOwner(ownerAccountId);
    return items.length;
  }

  async insert(record: SharedProfileRecord): Promise<void> {
    if (this.collection.insertOne) {
      await this.collection.insertOne(
        record as unknown as Record<string, unknown>,
      );
      return;
    }
    await this.collection.replaceOne(
      { _id: record._id },
      record as unknown as Record<string, unknown>,
      { upsert: true },
    );
  }

  async replace(record: SharedProfileRecord): Promise<void> {
    await this.collection.replaceOne(
      { _id: record._id },
      record as unknown as Record<string, unknown>,
    );
  }

  async deleteById(id: string): Promise<void> {
    await this.collection.deleteOne({ _id: id });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function generateShortId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

function assertValidProfileId(id: string | undefined): string {
  if (!id || !PROFILE_ID_PATTERN.test(id)) {
    throw new AccountError(404, "profile_not_found", "Shared profile not found");
  }
  return id;
}

function parseNonEmptyString(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new AccountError(422, "invalid_profile", `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new AccountError(
      422,
      "invalid_profile",
      `${field} must be 1-${maxLength} characters`,
    );
  }
  return trimmed;
}

function parsePositiveSafeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new AccountError(
      422,
      "invalid_profile",
      `${field} must be a positive safe integer`,
    );
  }
  return value;
}

export function validateSharedProfileInput(body: unknown): SharedProfileInput {
  if (!isPlainObject(body)) {
    throw new AccountError(422, "invalid_profile", "Body must be a JSON object");
  }

  const name = parseNonEmptyString(body.name, "name", 120);

  if (!isPlainObject(body.runtime)) {
    throw new AccountError(
      422,
      "invalid_profile",
      "runtime must be an object",
    );
  }
  const runtime: SharedProfileRuntime = {
    minecraft: parseNonEmptyString(
      body.runtime.minecraft,
      "runtime.minecraft",
      64,
    ),
  };
  for (const key of OPTIONAL_RUNTIME_KEYS) {
    const raw = body.runtime[key];
    if (raw !== undefined) {
      runtime[key] = parseNonEmptyString(raw, `runtime.${key}`, 64);
    }
  }

  if (!Array.isArray(body.mods)) {
    throw new AccountError(422, "invalid_profile", "mods must be an array");
  }
  if (body.mods.length > MAX_PROFILE_MODS) {
    throw new AccountError(
      422,
      "invalid_profile",
      `mods cannot exceed ${MAX_PROFILE_MODS} entries`,
    );
  }

  const mods: SharedProfileModEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < body.mods.length; i++) {
    const entry = body.mods[i];
    if (!isPlainObject(entry)) {
      throw new AccountError(
        422,
        "invalid_profile",
        `mods[${i}] must be an object`,
      );
    }
    const keys = Object.keys(entry);
    if (keys.length !== 1) {
      throw new AccountError(
        422,
        "invalid_profile",
        `mods[${i}] must contain exactly one provider key`,
      );
    }
    if (keys[0] === "modrinth") {
      const m = entry.modrinth;
      if (!isPlainObject(m)) {
        throw new AccountError(
          422,
          "invalid_profile",
          `mods[${i}].modrinth must be an object`,
        );
      }
      const mKeys = Object.keys(m);
      if (
        mKeys.length !== 2 || !mKeys.includes("projectId") ||
        !mKeys.includes("versionId")
      ) {
        throw new AccountError(
          422,
          "invalid_profile",
          `mods[${i}].modrinth must contain only projectId and versionId`,
        );
      }
      const projectId = parseNonEmptyString(
        m.projectId,
        `mods[${i}].modrinth.projectId`,
        64,
      );
      const versionId = parseNonEmptyString(
        m.versionId,
        `mods[${i}].modrinth.versionId`,
        64,
      );
      const dedupeKey = `modrinth:${projectId}:${versionId}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        mods.push({ modrinth: { projectId, versionId } });
      }
    } else if (keys[0] === "curseforge") {
      const cf = entry.curseforge;
      if (!isPlainObject(cf)) {
        throw new AccountError(
          422,
          "invalid_profile",
          `mods[${i}].curseforge must be an object`,
        );
      }
      const cfKeys = Object.keys(cf);
      if (
        cfKeys.length !== 2 || !cfKeys.includes("projectId") ||
        !cfKeys.includes("fileId")
      ) {
        throw new AccountError(
          422,
          "invalid_profile",
          `mods[${i}].curseforge must contain only projectId and fileId`,
        );
      }
      const projectId = parsePositiveSafeInt(
        cf.projectId,
        `mods[${i}].curseforge.projectId`,
      );
      const fileId = parsePositiveSafeInt(
        cf.fileId,
        `mods[${i}].curseforge.fileId`,
      );
      const dedupeKey = `curseforge:${projectId}:${fileId}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        mods.push({ curseforge: { projectId, fileId } });
      }
    } else {
      throw new AccountError(
        422,
        "invalid_profile",
        `mods[${i}] has unsupported provider`,
      );
    }
  }

  return { name, runtime, mods };
}

function toPublicProfile(
  record: SharedProfileRecord,
  origin: string,
): SharedProfileResponse {
  return {
    id: record._id,
    url: `${origin}/p/${record._id}`,
    name: record.name,
    revision: record.revision,
    runtime: record.runtime,
    mods: record.mods,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toSummaryProfile(
  record: SharedProfileSummaryRecord,
  origin: string,
): SharedProfileSummaryResponse {
  return {
    id: record._id,
    url: `${origin}/p/${record._id}`,
    name: record.name,
    revision: record.revision,
    runtime: record.runtime,
    modCount: record.modCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || candidate === etag ||
      candidate === `W/${etag}`;
  });
}

function resolveOrigin(c: Context<AppEnv>, configuredOrigin?: string): string {
  if (configuredOrigin) return configuredOrigin.replace(/\/+$/, "");
  return new URL(c.req.url).origin;
}

async function resolveStore(
  c: Context<AppEnv>,
  explicitStore?: SharedProfileStore,
): Promise<SharedProfileStore> {
  if (explicitStore) return explicitStore;
  const d1 = c.env?.SHARED_PROFILES_DB;
  if (d1 && typeof d1.prepare === "function") {
    return new D1SharedProfileStore(d1);
  }
  const db = await c.var.getDb();
  return new MongoSharedProfileStore(db.collection(SHARED_PROFILES_COLLECTION));
}

export function createSharedProfileRoutes(
  resolve: AccountRuntimeResolver = getAccountRuntime,
  options: SharedProfileRouteOptions = {},
) {
  const app = new Hono<AppEnv>();
  const maxProfilesPerAccount = options.maxProfilesPerAccount ??
    DEFAULT_MAX_PROFILES_PER_ACCOUNT;
  const now = options.now ?? (() => new Date().toISOString());
  const generateId = options.generateId ?? generateShortId;
  const requireReadAuth = xmclAuth(["account:read"], resolve);
  const requireWriteAuth = xmclAuth(["account:write"], resolve);

  app.onError(handleAccountError);

  const readProfileHandler = async (c: Context<AppEnv>) => {
    const id = assertValidProfileId(c.req.param("id"));
    const store = await resolveStore(c, options.store);
    const record = await store.getById(id);
    if (!record) {
      throw new AccountError(
        404,
        "profile_not_found",
        "Shared profile not found",
      );
    }

    const etag = `"rev-${record.revision}"`;
    const cacheControl = "public, max-age=15, stale-while-revalidate=60";
    c.header("ETag", etag);
    c.header("Cache-Control", cacheControl);

    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }

    return c.json(toPublicProfile(record, resolveOrigin(c, options.publicOrigin)));
  };

  app.get("/p/:id", readProfileHandler);
  app.get("/v1/profiles/:id", readProfileHandler);

  app.get("/v1/profiles", requireReadAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const store = await resolveStore(c, options.store);
    const rows = await store.listByOwner(principal.accountId);
    const origin = resolveOrigin(c, options.publicOrigin);
    const payload: SharedProfileListResponse = {
      profiles: rows.map((row) => toSummaryProfile(row, origin)),
      limit: maxProfilesPerAccount,
    };
    return c.json(payload, 200);
  });

  app.post("/v1/profiles", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const input = validateSharedProfileInput(await jsonBody(c));
    const store = await resolveStore(c, options.store);

    const existingCount = await store.countByOwner(principal.accountId);
    if (existingCount >= maxProfilesPerAccount) {
      throw new AccountError(
        409,
        "profile_limit_exceeded",
        `Account cannot exceed ${maxProfilesPerAccount} shared profiles`,
      );
    }

    const timestamp = now();
    let id = generateId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const collision = await store.getById(id);
      if (!collision) break;
      id = generateId();
    }

    const record: SharedProfileRecord = {
      _id: id,
      ownerAccountId: principal.accountId,
      name: input.name,
      revision: 1,
      runtime: input.runtime,
      mods: input.mods,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    await store.insert(record);

    return c.json(
      toPublicProfile(record, resolveOrigin(c, options.publicOrigin)),
      201,
    );
  });

  app.put("/v1/profiles/:id", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const id = assertValidProfileId(c.req.param("id"));
    const input = validateSharedProfileInput(await jsonBody(c));
    const store = await resolveStore(c, options.store);
    const existing = await store.getById(id);
    if (!existing) {
      throw new AccountError(
        404,
        "profile_not_found",
        "Shared profile not found",
      );
    }
    if (existing.ownerAccountId !== principal.accountId) {
      throw new AccountError(
        403,
        "forbidden",
        "Only the profile owner can modify this shared profile",
      );
    }

    const updated: SharedProfileRecord = {
      _id: existing._id,
      ownerAccountId: existing.ownerAccountId,
      name: input.name,
      revision: existing.revision + 1,
      runtime: input.runtime,
      mods: input.mods,
      createdAt: existing.createdAt,
      updatedAt: now(),
    };

    await store.replace(updated);

    return c.json(
      toPublicProfile(updated, resolveOrigin(c, options.publicOrigin)),
      200,
    );
  });

  app.delete("/v1/profiles/:id", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const id = assertValidProfileId(c.req.param("id"));
    const store = await resolveStore(c, options.store);
    const existing = await store.getById(id);
    if (!existing) {
      throw new AccountError(
        404,
        "profile_not_found",
        "Shared profile not found",
      );
    }
    if (existing.ownerAccountId !== principal.accountId) {
      throw new AccountError(
        403,
        "forbidden",
        "Only the profile owner can delete this shared profile",
      );
    }

    await store.deleteById(id);
    return c.body(null, 204);
  });

  return app;
}

export default createSharedProfileRoutes();
