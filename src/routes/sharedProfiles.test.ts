import assert from "node:assert/strict";
import type { AccountRuntime } from "../accountRuntime.ts";
import { createApp } from "../app.ts";
import type { D1Database, D1PreparedStatement } from "../cloudflare/types.ts";
import type { Db, MongoCollection } from "../db.ts";
import {
  DEFAULT_MAX_PROFILES_PER_ACCOUNT,
  SHARED_PROFILES_COLLECTION,
  type SharedProfileRecord,
} from "./sharedProfiles.ts";

class InMemoryCollection implements MongoCollection {
  readonly docs = new Map<string, Record<string, unknown>>();

  async findOne(filter: Record<string, unknown>) {
    if (typeof filter._id === "string") {
      const doc = this.docs.get(filter._id);
      return doc ? structuredClone(doc) : null;
    }
    for (const doc of this.docs.values()) {
      if (Object.entries(filter).every(([k, v]) => doc[k] === v)) {
        return structuredClone(doc);
      }
    }
    return null;
  }

  find(filter: Record<string, unknown>) {
    const matched = [...this.docs.values()]
      .filter((doc) => Object.entries(filter).every(([k, v]) => doc[k] === v))
      .map((doc) => structuredClone(doc));
    return {
      sort(spec: Record<string, 1 | -1>) {
        const [[field, dir]] = Object.entries(spec);
        const sorted = [...matched].sort((a, b) => {
          const cmp = String(a[field] ?? "").localeCompare(String(b[field] ?? ""));
          return dir === -1 ? -cmp : cmp;
        });
        return {
          toArray: async () => sorted,
        };
      },
      toArray: async () => matched,
    };
  }

  async findOneAndUpdate() {
    throw new Error("not implemented");
  }

  async updateOne() {
    throw new Error("not implemented");
  }

  async replaceOne(
    filter: Record<string, unknown>,
    replacement: Record<string, unknown>,
    options?: { upsert?: boolean },
  ) {
    const id = String(filter._id ?? replacement._id);
    if (!this.docs.has(id) && !options?.upsert) return { modifiedCount: 0 };
    this.docs.set(id, structuredClone(replacement));
    return { modifiedCount: 1 };
  }

  async deleteOne(filter: Record<string, unknown>) {
    const id = String(filter._id);
    const deleted = this.docs.delete(id);
    return { deletedCount: deleted ? 1 : 0 };
  }

  async insertOne(document: Record<string, unknown>) {
    const id = String(document._id);
    if (this.docs.has(id)) {
      throw new Error(`Duplicate key: ${id}`);
    }
    this.docs.set(id, structuredClone(document));
    return { insertedId: id };
  }

  async countDocuments(filter: Record<string, unknown>) {
    let count = 0;
    for (const doc of this.docs.values()) {
      if (Object.entries(filter).every(([k, v]) => doc[k] === v)) {
        count++;
      }
    }
    return count;
  }
}

interface FakeD1Row {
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

class InMemoryD1Database implements D1Database {
  readonly rows = new Map<string, FakeD1Row>();

  prepare(query: string): D1PreparedStatement {
    let params: unknown[] = [];
    const self = this;
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        params = values;
        return stmt;
      },
      async first<T = Record<string, unknown>>() {
        if (query.startsWith("SELECT COUNT(*) AS total FROM shared_profiles")) {
          const ownerId = String(params[0]);
          let total = 0;
          for (const row of self.rows.values()) {
            if (row.owner_account_id === ownerId) total++;
          }
          return { total } as unknown as T;
        }
        if (query.includes("WHERE id = ?1")) {
          const row = self.rows.get(String(params[0]));
          return (row ? structuredClone(row) : null) as unknown as T | null;
        }
        throw new Error(`Unsupported D1 first() query: ${query}`);
      },
      async all<T = Record<string, unknown>>() {
        if (query.includes("WHERE owner_account_id = ?1")) {
          const ownerId = String(params[0]);
          const results = [...self.rows.values()]
            .filter((row) => row.owner_account_id === ownerId)
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
            .map((row) => structuredClone(row)) as unknown as T[];
          return { results };
        }
        throw new Error(`Unsupported D1 all() query: ${query}`);
      },
      async run() {
        if (query.startsWith("INSERT INTO shared_profiles")) {
          const row: FakeD1Row = {
            id: String(params[0]),
            owner_account_id: String(params[1]),
            name: String(params[2]),
            revision: Number(params[3]),
            runtime_json: String(params[4]),
            mods_json: String(params[5]),
            mod_count: Number(params[6]),
            created_at: String(params[7]),
            updated_at: String(params[8]),
          };
          self.rows.set(row.id, row);
          return { success: true };
        }
        if (query.startsWith("UPDATE shared_profiles")) {
          const id = String(params[0]);
          const existing = self.rows.get(id);
          if (existing) {
            self.rows.set(id, {
              ...existing,
              name: String(params[1]),
              revision: Number(params[2]),
              runtime_json: String(params[3]),
              mods_json: String(params[4]),
              mod_count: Number(params[5]),
              updated_at: String(params[6]),
            });
          }
          return { success: true };
        }
        if (query.startsWith("DELETE FROM shared_profiles")) {
          self.rows.delete(String(params[0]));
          return { success: true };
        }
        throw new Error(`Unsupported D1 run() query: ${query}`);
      },
    };
    return stmt;
  }
}

interface PrincipalFixture {
  accountId: string;
  scopes: string[];
}

const TOKENS: Record<string, PrincipalFixture> = {
  "owner-write": {
    accountId: "account_owner",
    scopes: ["account:read", "account:write"],
  },
  "owner-read-only": { accountId: "account_owner", scopes: ["account:read"] },
  "other-write": {
    accountId: "account_other",
    scopes: ["account:read", "account:write"],
  },
};

function createFixture(useD1 = false) {
  const collection = new InMemoryCollection();
  const d1 = useD1 ? new InMemoryD1Database() : undefined;
  let mongoAccessCount = 0;
  const db: Db = {
    collection(name: string) {
      mongoAccessCount++;
      assert.equal(name, SHARED_PROFILES_COLLECTION);
      return collection;
    },
  };
  const runtime = {
    sessions: {
      verify: async (token: string) => {
        const match = TOKENS[token];
        if (!match) {
          throw new Error("unexpected token");
        }
        return {
          sessionId: `session_${token}`,
          familyId: `family_${token}`,
          accountId: match.accountId,
          scopes: match.scopes,
          issuedAt: "2026-07-22T00:00:00Z",
          expiresAt: "2026-07-23T00:00:00Z",
        };
      },
    },
  } as unknown as AccountRuntime;

  const app = createApp((app) => {
    app.use("*", async (c, next) => {
      c.set("accountRuntime", runtime);
      c.set("getDb", async () => db);
      await next();
    });
  }, { routeSurface: "api" });

  const request = (url: string, init?: RequestInit) =>
    app.request(url, init, d1 ? { SHARED_PROFILES_DB: d1 } : undefined);

  return {
    app,
    request,
    collection,
    d1,
    getMongoAccessCount: () => mongoAccessCount,
  };
}

function validPayload() {
  return {
    name: "  Fabric 1.21.4 Pack  ",
    runtime: {
      minecraft: "1.21.4",
      fabricLoader: "0.16.10",
      unknownField: "ignored",
    },
    mods: [
      { modrinth: { projectId: "AANobbMI", versionId: "mc1.21.4-0.6.5" } },
      { modrinth: { projectId: "AANobbMI", versionId: "mc1.21.4-0.6.5" } },
      { curseforge: { projectId: 394468, fileId: 6123456 } },
    ],
  };
}

Deno.test("shared profiles require authentication for list, POST, PUT, and DELETE", async () => {
  const { request } = createFixture(true);

  const listRes = await request("https://api.xmcl.app/v1/profiles");
  assert.equal(listRes.status, 401);
  assert.equal((await listRes.json()).error, "authentication_required");

  const postRes = await request("https://api.xmcl.app/v1/profiles", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(validPayload()),
  });
  assert.equal(postRes.status, 401);
  assert.equal((await postRes.json()).error, "authentication_required");

  const putRes = await request(
    "https://api.xmcl.app/v1/profiles/abcdefghij12",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload()),
    },
  );
  assert.equal(putRes.status, 401);
  assert.equal((await putRes.json()).error, "authentication_required");

  const deleteRes = await request(
    "https://api.xmcl.app/v1/profiles/abcdefghij12",
    { method: "DELETE" },
  );
  assert.equal(deleteRes.status, 401);
  assert.equal((await deleteRes.json()).error, "authentication_required");
});

Deno.test("shared profiles require account:write scope for mutations while allowing account:read to list", async () => {
  const { request } = createFixture(true);

  const listRes = await request("https://api.xmcl.app/v1/profiles", {
    headers: { authorization: "Bearer owner-read-only" },
  });
  assert.equal(listRes.status, 200);
  assert.deepEqual(await listRes.json(), {
    profiles: [],
    limit: DEFAULT_MAX_PROFILES_PER_ACCOUNT,
  });

  const postRes = await request("https://api.xmcl.app/v1/profiles", {
    method: "POST",
    headers: {
      authorization: "Bearer owner-read-only",
      "content-type": "application/json",
    },
    body: JSON.stringify(validPayload()),
  });
  assert.equal(postRes.status, 403);
  assert.equal((await postRes.json()).error, "insufficient_scope");
});

for (const mode of ["d1", "mongo"] as const) {
  Deno.test(`shared profiles lifecycle on ${mode}: create, list, public read with ETag/304, update, ownership checks, delete`, async () => {
    const { request, getMongoAccessCount } = createFixture(mode === "d1");

    const createRes = await request("https://api.xmcl.app/v1/profiles", {
      method: "POST",
      headers: {
        authorization: "Bearer owner-write",
        "content-type": "application/json",
      },
      body: JSON.stringify(validPayload()),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.id, /^[A-Za-z0-9_-]{6,32}$/);
    assert.equal(created.url, `https://api.xmcl.app/p/${created.id}`);
    assert.equal(created.name, "Fabric 1.21.4 Pack");
    assert.equal(created.revision, 1);
    assert.deepEqual(created.runtime, {
      minecraft: "1.21.4",
      fabricLoader: "0.16.10",
    });
    assert.deepEqual(created.mods, [
      { modrinth: { projectId: "AANobbMI", versionId: "mc1.21.4-0.6.5" } },
      { curseforge: { projectId: 394468, fileId: 6123456 } },
    ]);
    assert.equal("ownerAccountId" in created, false);

    // Create a second profile for another account to verify list isolation
    const otherCreate = await request("https://api.xmcl.app/v1/profiles", {
      method: "POST",
      headers: {
        authorization: "Bearer other-write",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Other User Pack",
        runtime: { minecraft: "1.20.1" },
        mods: [],
      }),
    });
    assert.equal(otherCreate.status, 201);

    // Owner GET /v1/profiles lists only owner's profiles with summary metadata
    const listRes = await request("https://api.xmcl.app/v1/profiles", {
      headers: { authorization: "Bearer owner-read-only" },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.limit, DEFAULT_MAX_PROFILES_PER_ACCOUNT);
    assert.equal(listBody.profiles.length, 1);
    assert.equal(listBody.profiles[0].id, created.id);
    assert.equal(listBody.profiles[0].url, created.url);
    assert.equal(listBody.profiles[0].name, "Fabric 1.21.4 Pack");
    assert.equal(listBody.profiles[0].revision, 1);
    assert.equal(listBody.profiles[0].modCount, 2);
    assert.equal("mods" in listBody.profiles[0], false);
    assert.equal("ownerAccountId" in listBody.profiles[0], false);

    // Public GET /p/:id without auth
    const getRes = await request(`https://api.xmcl.app/p/${created.id}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("etag"), '"rev-1"');
    assert.equal(
      getRes.headers.get("cache-control"),
      "public, max-age=15, stale-while-revalidate=60",
    );
    const fetched = await getRes.json();
    assert.deepEqual(fetched, created);
    assert.equal("ownerAccountId" in fetched, false);

    // Conditional GET returns 304
    const notModifiedRes = await request(
      `https://api.xmcl.app/p/${created.id}`,
      { headers: { "if-none-match": '"rev-1"' } },
    );
    assert.equal(notModifiedRes.status, 304);

    // Public GET /v1/profiles/:id also works without auth
    const getV1Res = await request(
      `https://api.xmcl.app/v1/profiles/${created.id}`,
    );
    assert.equal(getV1Res.status, 200);
    assert.equal(getV1Res.headers.get("etag"), '"rev-1"');

    // Non-owner PUT returns 403
    const forbiddenPut = await request(
      `https://api.xmcl.app/v1/profiles/${created.id}`,
      {
        method: "PUT",
        headers: {
          authorization: "Bearer other-write",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Hijack",
          runtime: { minecraft: "1.21.4" },
          mods: [],
        }),
      },
    );
    assert.equal(forbiddenPut.status, 403);
    assert.equal((await forbiddenPut.json()).error, "forbidden");

    // Owner PUT updates and increments revision
    const updateRes = await request(
      `https://api.xmcl.app/v1/profiles/${created.id}`,
      {
        method: "PUT",
        headers: {
          authorization: "Bearer owner-write",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Fabric 1.21.4 Pack v2",
          runtime: { minecraft: "1.21.4", fabricLoader: "0.16.11" },
          mods: [],
        }),
      },
    );
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.id, created.id);
    assert.equal(updated.name, "Fabric 1.21.4 Pack v2");
    assert.equal(updated.revision, 2);
    assert.deepEqual(updated.mods, []);

    // List reflects updated revision and modCount
    const listAfterUpdate = await (
      await request("https://api.xmcl.app/v1/profiles", {
        headers: { authorization: "Bearer owner-read-only" },
      })
    ).json();
    assert.equal(listAfterUpdate.profiles[0].revision, 2);
    assert.equal(listAfterUpdate.profiles[0].modCount, 0);

    // Old ETag no longer returns 304
    const getUpdatedRes = await request(
      `https://api.xmcl.app/p/${created.id}`,
      { headers: { "if-none-match": '"rev-1"' } },
    );
    assert.equal(getUpdatedRes.status, 200);
    assert.equal(getUpdatedRes.headers.get("etag"), '"rev-2"');

    // Non-owner DELETE returns 403
    const forbiddenDelete = await request(
      `https://api.xmcl.app/v1/profiles/${created.id}`,
      {
        method: "DELETE",
        headers: { authorization: "Bearer other-write" },
      },
    );
    assert.equal(forbiddenDelete.status, 403);
    assert.equal((await forbiddenDelete.json()).error, "forbidden");

    // Owner DELETE returns 204 and subsequent GET returns 404
    const deleteRes = await request(
      `https://api.xmcl.app/v1/profiles/${created.id}`,
      {
        method: "DELETE",
        headers: { authorization: "Bearer owner-write" },
      },
    );
    assert.equal(deleteRes.status, 204);

    const afterDelete = await request(`https://api.xmcl.app/p/${created.id}`);
    assert.equal(afterDelete.status, 404);
    assert.equal((await afterDelete.json()).error, "profile_not_found");

    if (mode === "d1") {
      assert.equal(
        getMongoAccessCount(),
        0,
        "D1 mode must never touch MongoDB",
      );
    }
  });
}

Deno.test("shared profiles validate inputs, id format, mod limits, and per-account quota on D1", async () => {
  const { request, d1 } = createFixture(true);

  const badIdRes = await request("https://api.xmcl.app/p/bad!");
  assert.equal(badIdRes.status, 404);
  assert.equal((await badIdRes.json()).error, "profile_not_found");

  const invalidBodies = [
    { name: "   ", runtime: { minecraft: "1.21.4" }, mods: [] },
    { name: "No MC", runtime: {}, mods: [] },
    {
      name: "Both providers",
      runtime: { minecraft: "1.21.4" },
      mods: [
        {
          modrinth: { projectId: "a", versionId: "b" },
          curseforge: { projectId: 1, fileId: 2 },
        },
      ],
    },
    {
      name: "Unknown provider",
      runtime: { minecraft: "1.21.4" },
      mods: [{ github: { repo: "foo/bar" } }],
    },
    {
      name: "Non-positive curseforge id",
      runtime: { minecraft: "1.21.4" },
      mods: [{ curseforge: { projectId: 0, fileId: 123 } }],
    },
    {
      name: "Too many mods",
      runtime: { minecraft: "1.21.4" },
      mods: Array.from({ length: 1001 }, (_, i) => ({
        curseforge: { projectId: i + 1, fileId: i + 1 },
      })),
    },
  ];

  for (const body of invalidBodies) {
    const res = await request("https://api.xmcl.app/v1/profiles", {
      method: "POST",
      headers: {
        authorization: "Bearer owner-write",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error, "invalid_profile");
  }

  for (let i = 0; i < DEFAULT_MAX_PROFILES_PER_ACCOUNT; i++) {
    const id = `prof_${String(i).padStart(4, "0")}`;
    const record: SharedProfileRecord = {
      _id: id,
      ownerAccountId: "account_owner",
      name: `Pack ${i}`,
      revision: 1,
      runtime: { minecraft: "1.21.4" },
      mods: [],
      createdAt: "2026-07-22T00:00:00Z",
      updatedAt: "2026-07-22T00:00:00Z",
    };
    d1!.rows.set(id, {
      id: record._id,
      owner_account_id: record.ownerAccountId,
      name: record.name,
      revision: record.revision,
      runtime_json: JSON.stringify(record.runtime),
      mods_json: JSON.stringify(record.mods),
      mod_count: 0,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    });
  }

  const quotaRes = await request("https://api.xmcl.app/v1/profiles", {
    method: "POST",
    headers: {
      authorization: "Bearer owner-write",
      "content-type": "application/json",
    },
    body: JSON.stringify(validPayload()),
  });
  assert.equal(quotaRes.status, 409);
  assert.equal((await quotaRes.json()).error, "profile_limit_exceeded");
});
