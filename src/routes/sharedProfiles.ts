import { Hono } from "hono";
import type { Context } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError, jsonBody } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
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

export interface SharedProfileInput {
  name: string;
  runtime: SharedProfileRuntime;
  mods: SharedProfileModEntry[];
}

export interface SharedProfileRouteOptions {
  maxProfilesPerAccount?: number;
  publicOrigin?: string;
  now?: () => string;
  generateId?: () => string;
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

export function createSharedProfileRoutes(
  resolve: AccountRuntimeResolver = getAccountRuntime,
  options: SharedProfileRouteOptions = {},
) {
  const app = new Hono<AppEnv>();
  const maxProfilesPerAccount = options.maxProfilesPerAccount ??
    DEFAULT_MAX_PROFILES_PER_ACCOUNT;
  const now = options.now ?? (() => new Date().toISOString());
  const generateId = options.generateId ?? generateShortId;
  const requireWriteAuth = xmclAuth(["account:write"], resolve);

  app.onError(handleAccountError);

  const readProfileHandler = async (c: Context<AppEnv>) => {
    const id = assertValidProfileId(c.req.param("id"));
    const db = await c.var.getDb();
    const collection = db.collection(SHARED_PROFILES_COLLECTION);
    const record = await collection.findOne({ _id: id }) as
      | SharedProfileRecord
      | null
      | undefined;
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

  app.post("/v1/profiles", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const input = validateSharedProfileInput(await jsonBody(c));
    const db = await c.var.getDb();
    const collection = db.collection(SHARED_PROFILES_COLLECTION);

    if (collection.countDocuments) {
      const existingCount = await collection.countDocuments({
        ownerAccountId: principal.accountId,
      });
      if (existingCount >= maxProfilesPerAccount) {
        throw new AccountError(
          409,
          "profile_limit_exceeded",
          `Account cannot exceed ${maxProfilesPerAccount} shared profiles`,
        );
      }
    }

    const timestamp = now();
    let id = generateId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const collision = await collection.findOne({ _id: id });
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

    if (collection.insertOne) {
      await collection.insertOne(record as unknown as Record<string, unknown>);
    } else {
      await collection.replaceOne(
        { _id: record._id },
        record as unknown as Record<string, unknown>,
        { upsert: true },
      );
    }

    return c.json(
      toPublicProfile(record, resolveOrigin(c, options.publicOrigin)),
      201,
    );
  });

  app.put("/v1/profiles/:id", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const id = assertValidProfileId(c.req.param("id"));
    const input = validateSharedProfileInput(await jsonBody(c));
    const db = await c.var.getDb();
    const collection = db.collection(SHARED_PROFILES_COLLECTION);
    const existing = await collection.findOne({ _id: id }) as
      | SharedProfileRecord
      | null
      | undefined;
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

    await collection.replaceOne(
      { _id: id },
      updated as unknown as Record<string, unknown>,
    );

    return c.json(
      toPublicProfile(updated, resolveOrigin(c, options.publicOrigin)),
      200,
    );
  });

  app.delete("/v1/profiles/:id", requireWriteAuth, async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const id = assertValidProfileId(c.req.param("id"));
    const db = await c.var.getDb();
    const collection = db.collection(SHARED_PROFILES_COLLECTION);
    const existing = await collection.findOne({ _id: id }) as
      | SharedProfileRecord
      | null
      | undefined;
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

    await collection.deleteOne({ _id: id });
    return c.body(null, 204);
  });

  return app;
}

export default createSharedProfileRoutes();
