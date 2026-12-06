import assert from "node:assert/strict";
import type { AccountRuntime } from "../accountRuntime.ts";
import { createApp } from "../app.ts";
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

interface PrincipalFixture {
  accountId: string;
  scopes: string[];
}

const TOKENS: Record<string, PrincipalFixture> = {
  "owner-write": { accountId: "account_owner", scopes: ["account:write"] },
  "owner-read-only": { accountId: "account_owner", scopes: ["account:read"] },
  "other-write": { accountId: "account_other", scopes: ["account:write"] },
};

function createFixture() {
  const collection = new InMemoryCollection();
  const db: Db = {
    collection(name: string) {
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

  return { app, collection };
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

Deno.test("shared profiles require authentication for POST, PUT, and DELETE", async () => {
  const { app } = createFixture();

  const postRes = await app.request("https://api.xmcl.app/v1/profiles", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(validPayload()),
  });
  assert.equal(postRes.status, 401);
  assert.equal((await postRes.json()).error, "authentication_required");

  const putRes = await app.request(
    "https://api.xmcl.app/v1/profiles/abcdefghij12",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload()),
    },
  );
  assert.equal(putRes.status, 401);
  assert.equal((await putRes.json()).error, "authentication_required");

  const deleteRes = await app.request(
    "https://api.xmcl.app/v1/profiles/abcdefghij12",
    { method: "DELETE" },
  );
  assert.equal(deleteRes.status, 401);
  assert.equal((await deleteRes.json()).error, "authentication_required");
});

Deno.test("shared profiles require account:write scope for mutations", async () => {
  const { app } = createFixture();

  const postRes = await app.request("https://api.xmcl.app/v1/profiles", {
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

Deno.test("shared profiles lifecycle: create, public read with ETag/304, update, ownership checks, delete", async () => {
  const { app } = createFixture();

  const createRes = await app.request("https://api.xmcl.app/v1/profiles", {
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

  // Public GET /p/:id without auth
  const getRes = await app.request(`https://api.xmcl.app/p/${created.id}`);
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
  const notModifiedRes = await app.request(
    `https://api.xmcl.app/p/${created.id}`,
    { headers: { "if-none-match": '"rev-1"' } },
  );
  assert.equal(notModifiedRes.status, 304);

  // Public GET /v1/profiles/:id also works without auth
  const getV1Res = await app.request(
    `https://api.xmcl.app/v1/profiles/${created.id}`,
  );
  assert.equal(getV1Res.status, 200);
  assert.equal(getV1Res.headers.get("etag"), '"rev-1"');

  // Non-owner PUT returns 403
  const forbiddenPut = await app.request(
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
  const updateRes = await app.request(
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

  // Old ETag no longer returns 304
  const getUpdatedRes = await app.request(
    `https://api.xmcl.app/p/${created.id}`,
    { headers: { "if-none-match": '"rev-1"' } },
  );
  assert.equal(getUpdatedRes.status, 200);
  assert.equal(getUpdatedRes.headers.get("etag"), '"rev-2"');

  // Non-owner DELETE returns 403
  const forbiddenDelete = await app.request(
    `https://api.xmcl.app/v1/profiles/${created.id}`,
    {
      method: "DELETE",
      headers: { authorization: "Bearer other-write" },
    },
  );
  assert.equal(forbiddenDelete.status, 403);
  assert.equal((await forbiddenDelete.json()).error, "forbidden");

  // Owner DELETE returns 204 and subsequent GET returns 404
  const deleteRes = await app.request(
    `https://api.xmcl.app/v1/profiles/${created.id}`,
    {
      method: "DELETE",
      headers: { authorization: "Bearer owner-write" },
    },
  );
  assert.equal(deleteRes.status, 204);

  const afterDelete = await app.request(`https://api.xmcl.app/p/${created.id}`);
  assert.equal(afterDelete.status, 404);
  assert.equal((await afterDelete.json()).error, "profile_not_found");
});

Deno.test("shared profiles validate inputs, id format, mod limits, and per-account quota", async () => {
  const { app, collection } = createFixture();

  const badIdRes = await app.request("https://api.xmcl.app/p/bad!");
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
    const res = await app.request("https://api.xmcl.app/v1/profiles", {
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

  // Fill account quota to limit
  for (let i = 0; i < DEFAULT_MAX_PROFILES_PER_ACCOUNT; i++) {
    const record: SharedProfileRecord = {
      _id: `profile_${String(i).padStart(4, "0")}`,
      ownerAccountId: "account_owner",
      name: `Pack ${i}`,
      revision: 1,
      runtime: { minecraft: "1.21.4" },
      mods: [],
      createdAt: "2026-07-22T00:00:00Z",
      updatedAt: "2026-07-22T00:00:00Z",
    };
    await collection.insertOne(record as unknown as Record<string, unknown>);
  }

  const quotaRes = await app.request("https://api.xmcl.app/v1/profiles", {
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
