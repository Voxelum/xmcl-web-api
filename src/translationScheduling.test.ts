import assert from "node:assert/strict";
import type { AppConfig } from "./config.ts";
import { getHasher } from "./hasher.ts";
import {
  fetchTranslationSource,
  runTranslationScheduledSweep,
  scheduledReason,
  translateScheduledSource,
} from "./translationScheduling.ts";
import type {
  TranslationEdgeCache,
  TranslationEdgeValue,
} from "./translationEdgeCache.ts";
import type {
  TranslationRecord,
  TranslationStore,
} from "./translationStore.ts";

function dueRecord(
  overrides: Partial<TranslationRecord> = {},
): TranslationRecord {
  return {
    locale: "ja",
    type: "modrinth",
    projectId: "project",
    contentType: "text/markdown",
    status: "pending",
    accessCount: 1,
    firstAccessedAt: "2026-01-01T00:00:00.000Z",
    lastAccessedAt: "2026-01-01T00:00:00.000Z",
    nextProcessAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    etag: 'W/"due"',
    ...overrides,
  };
}

class ScheduledStore implements TranslationStore {
  translated?: string;
  completed = 0;
  failure?: string;
  failed = 0;
  claimedUntil: string[] = [];
  failedUntil?: string;
  edgeCompleted = 0;
  edgeRetriedAt?: string;

  constructor(readonly due: TranslationRecord[]) {}

  get() {
    return Promise.resolve(undefined);
  }
  recordAccess() {
    return Promise.resolve(this.due[0]);
  }
  listDue(_now: Date, limit: number) {
    return Promise.resolve(this.due.slice(0, limit));
  }
  claim(record: TranslationRecord, leaseToken: string, leaseExpiresAt: Date) {
    this.claimedUntil.push(leaseExpiresAt.toISOString());
    return Promise.resolve({
      ...record,
      status: "processing" as const,
      leaseToken,
      leaseExpiresAt: leaseExpiresAt.toISOString(),
      etag: 'W/"claimed"',
    });
  }
  putTranslation(
    _record: TranslationRecord,
    input: {
      content: string;
      contentType: "text/markdown" | "text/html";
      sourceHash: string;
      nextProcessAt: Date;
    },
  ) {
    this.translated = input.content;
    return Promise.resolve();
  }
  stageEdgeSync(
    _record: TranslationRecord,
    input: {
      content: string;
      contentType: "text/markdown" | "text/html";
      sourceHash: string;
      nextProcessAt: Date;
    },
  ) {
    this.translated = input.content;
    return Promise.resolve();
  }
  complete() {
    this.completed++;
    return Promise.resolve();
  }
  fail(_record: TranslationRecord, _error: string, nextProcessAt: Date) {
    this.failure = _error;
    this.failed++;
    this.failedUntil = nextProcessAt.toISOString();
    return Promise.resolve();
  }
  completeEdgeSync() {
    this.edgeCompleted++;
    return Promise.resolve();
  }
  retryEdgeSync(_record: TranslationRecord, retryAt: Date) {
    this.edgeRetriedAt = retryAt.toISOString();
    return Promise.resolve();
  }
}

const config = {
  AGNES_API_KEYS: '["agnes-key"]',
} as AppConfig;

Deno.test("scheduled translation fetches source with controlled headers", async () => {
  let request: Request | undefined;
  const source = await fetchTranslationSource(
    { type: "curseforge", projectId: "1234" },
    "curseforge-key",
    async (input, init) => {
      request = new Request(input, init);
      return Response.json({ data: "<p>Source</p>" });
    },
  );

  assert.equal(source.body, "<p>Source</p>");
  assert.equal(source.contentType, "text/html");
  assert.equal(request!.headers.get("x-api-key"), "curseforge-key");
  assert.equal(
    request!.headers.get("user-agent"),
    "xmcl-web-api/translation-scheduler",
  );
  assert.equal(request!.headers.has("authorization"), false);
  assert.equal(request!.headers.has("cookie"), false);
});

Deno.test("scheduled sweep translates and writes due records", async () => {
  const store = new ScheduledStore([dueRecord()]);
  const result = await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    fetcher: async () => Response.json({ body: "Source description" }),
    translateSource: (
      locale,
      source,
      contentType,
      apiKey,
    ) => {
      assert.equal(locale, "ja");
      assert.equal(source, "Source description");
      assert.equal(contentType, "text/markdown");
      assert.equal(apiKey, "agnes-key");
      return Promise.resolve("Translated description");
    },
  });

  assert.deepEqual(result, {
    claimed: 1,
    translated: 1,
    unchanged: 0,
    failed: 0,
    edgeSynced: 0,
    edgeSyncFailed: 0,
    edgeRetryScheduled: 0,
    edgeOnly: 0,
  });
  assert.equal(store.translated, "Translated description");
});

Deno.test("scheduled sweep writes Table before propagating to edge cache", async () => {
  const order: string[] = [];
  const store = new ScheduledStore([dueRecord()]);
  store.stageEdgeSync = (_record, _input) => {
    order.push("table");
    return Promise.resolve();
  };
  const values: TranslationEdgeValue[] = [];
  const edgeCache: TranslationEdgeCache = {
    get: () => Promise.resolve(undefined),
    put: (value) => {
      order.push("edge");
      values.push(value);
      return Promise.resolve();
    },
  };
  const result = await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    fetcher: async () => Response.json({ body: "Source description" }),
    translateSource: () => Promise.resolve("Translated"),
    edgeCache,
  });
  assert.deepEqual(order, ["table", "edge"]);
  assert.equal(values[0].content, "Translated");
  assert.equal(result.edgeSynced, 1);
  assert.equal(result.edgeSyncFailed, 0);
  assert.equal(result.edgeRetryScheduled, 0);
  assert.equal(result.edgeOnly, 0);
});

Deno.test("edge cache failure does not roll back a completed translation", async () => {
  const store = new ScheduledStore([dueRecord()]);
  const times = [
    new Date("2026-01-01T01:00:00.000Z"),
    new Date("2026-01-01T01:00:00.000Z"),
  ];
  const result = await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    clock: () => times.shift()!,
    fetcher: async () => Response.json({ body: "Source description" }),
    translateSource: () => Promise.resolve("Translated"),
    edgeCache: {
      get: () => Promise.resolve(undefined),
      put: () => Promise.reject(new Error("KV unavailable")),
    },
  });
  assert.equal(store.translated, "Translated");
  assert.equal(store.failed, 0);
  assert.equal(result.translated, 1);
  assert.equal(result.edgeSyncFailed, 1);
  assert.equal(result.edgeRetryScheduled, 1);
  assert.equal(store.edgeRetriedAt, "2026-01-01T01:05:00.000Z");
});

Deno.test("edge retry republishes Table content without fetching source", async () => {
  const store = new ScheduledStore([
    dueRecord({
      content: "Committed translation",
      sourceHash: "source-hash",
      edgeSyncPending: true,
      edgeSyncResumeAt: "2026-01-02T00:00:00.000Z",
    }),
  ]);
  const written: TranslationEdgeValue[] = [];
  const result = await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:05:00.000Z"),
    fetcher: async () => {
      throw new Error("edge-only retry must not fetch source");
    },
    edgeCache: {
      get: () => Promise.resolve(undefined),
      put: (value) => {
        written.push(value);
        return Promise.resolve();
      },
    },
  });
  assert.equal(written[0].content, "Committed translation");
  assert.equal(store.edgeCompleted, 1);
  assert.equal(result.edgeOnly, 1);
  assert.equal(result.edgeSynced, 1);
  assert.equal(result.translated, 0);
  assert.equal(result.unchanged, 0);
});

Deno.test("edge retry renews an expired cache validity window", async () => {
  const store = new ScheduledStore([
    dueRecord({
      content: "Committed translation",
      sourceHash: "source-hash",
      edgeSyncPending: true,
      edgeSyncResumeAt: "2026-01-01T00:00:00.000Z",
    }),
  ]);
  const times = [
    new Date("2026-01-02T01:00:00.000Z"),
    new Date("2026-01-02T01:00:00.000Z"),
  ];
  let validUntil = "";
  await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-02T01:00:00.000Z"),
    clock: () => times.shift()!,
    edgeCache: {
      get: () => Promise.resolve(undefined),
      put: (value) => {
        validUntil = value.validUntil;
        return Promise.resolve();
      },
    },
  });
  assert.equal(validUntil, "2026-01-02T01:15:00.000Z");
});

Deno.test("scheduled sweep skips translation when source hash is unchanged", async () => {
  const sourceHash = (await getHasher())("Stable source");

  const store = new ScheduledStore([
    dueRecord({ content: "Existing", sourceHash }),
  ]);
  const result = await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    fetcher: async () => Response.json({ body: "Stable source" }),
    translateSource: () => {
      throw new Error("unchanged source must not translate");
    },
  });
  assert.equal(result.unchanged, 1);
  assert.equal(store.completed, 1);
});

Deno.test("scheduled sweep anchors each lease to its claim time", async () => {
  const store = new ScheduledStore([
    dueRecord({ projectId: "first" }),
    dueRecord({ projectId: "second" }),
  ]);
  const claimTimes = [
    new Date("2026-01-01T01:00:00.000Z"),
    new Date("2026-01-01T01:01:00.000Z"),
    new Date("2026-01-01T01:05:00.000Z"),
    new Date("2026-01-01T01:06:00.000Z"),
  ];
  await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    clock: () => claimTimes.shift()!,
    fetcher: async () => Response.json({ body: "Source description" }),
    translateSource: () => Promise.resolve("Translated"),
  });
  assert.deepEqual(store.claimedUntil, [
    "2026-01-01T01:20:00.000Z",
    "2026-01-01T01:25:00.000Z",
  ]);
});

Deno.test("scheduled sweep anchors failure backoff to failure time", async () => {
  const store = new ScheduledStore([dueRecord()]);
  const times = [
    new Date("2026-01-01T01:00:00.000Z"),
    new Date("2026-01-01T02:30:00.000Z"),
  ];
  await runTranslationScheduledSweep(store, config, {
    now: new Date("2026-01-01T01:00:00.000Z"),
    clock: () => times.shift()!,
    fetcher: async () => new Response("failed", { status: 503 }),
  });
  assert.equal(store.failedUntil, "2026-01-01T03:30:00.000Z");
});

Deno.test("claim busy exposes fixed stage and partial counts without replay", async () => {
  const store = new ScheduledStore([
    dueRecord(),
    dueRecord({ projectId: "second" }),
  ]);
  const claim = store.claim.bind(store);
  let attempts = 0;
  store.claim = (...args) =>
    ++attempts === 2
      ? Promise.reject(new Error("SQLITE_BUSY secret"))
      : claim(...args);
  const stages: string[] = [];
  await assert.rejects(
    runTranslationScheduledSweep(store, config, {
      fetcher: async () => new Response(null, { status: 503 }),
      onStage(stage, counts) {
        stages.push(`${stage}:${counts?.failed ?? 0}`);
      },
    }),
    (error) => scheduledReason(error) === "busy",
  );
  assert.deepEqual(stages, ["keys:0", "list_due:0", "claim:0", "claim:1"]);
  assert.equal(store.failed, 1);
  assert.equal(attempts, 2);
});

Deno.test("provider diagnostics use fixed reasons before matching response snippets", () => {
  const parse = new SyntaxError("HTTP 429 database is locked");
  assert.equal(scheduledReason(parse, "provider"), "provider_invalid_json");
  assert.equal(scheduledReason(new SyntaxError(), "source"), "other");
  assert.equal(
    scheduledReason(new Error("Unexpected chat response: timeout"), "provider"),
    "provider_invalid_response",
  );
  assert.equal(
    scheduledReason(
      new Error("translation provider returned no content"),
      "provider",
    ),
    "provider_empty",
  );
  assert.equal(
    scheduledReason(new Error("Rate limited"), "provider"),
    "rate_limit",
  );
  assert.equal(scheduledReason(new Error("Rate limited"), "source"), "other");
});

Deno.test("scheduled provider checks HTTP before parsing non-JSON bodies", async () => {
  const original = globalThis.fetch;
  try {
    for (
      const [status, reason] of [
        [429, "rate_limit"],
        [502, "provider_5xx"],
        [401, "provider_auth"],
        [403, "provider_auth"],
        [400, "provider_http_other"],
        [200, "provider_invalid_json"],
      ] as const
    ) {
      globalThis.fetch = () =>
        Promise.resolve(new Response("not json", { status }));
      await assert.rejects(
        translateScheduledSource("fr", "hello", "text/markdown", "test"),
        (error) => scheduledReason(error, "provider") === reason,
      );
    }
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("scheduled chunk failures redact diagnostics and preserve committed content and hash", async () => {
  const original = globalThis.fetch;
  const log = console.error;
  const logs: unknown[] = [];
  console.error = (...args) => logs.push(args);
  const success = { choices: [{ message: { content: " translated " } }] };
  try {
    for (
      const [bad, reason] of [
        [{ error: { message: "private timeout" } }, "provider_error"],
        [
          { choices: [{ message: { content: null } }], detail: "private" },
          "provider_invalid_response",
        ],
        [{ choices: [{ message: { content: "  " } }] }, "provider_empty"],
      ] as const
    ) {
      let calls = 0;
      globalThis.fetch = async () =>
        Response.json(++calls === 1 ? success : bad);
      const record = dueRecord({ content: "old", sourceHash: "old-hash" });
      const store = new ScheduledStore([record]);
      await runTranslationScheduledSweep(store, config, {
        fetcher: async () =>
          Response.json({ body: "x".repeat(14999) + "\n## next" }),
      });
      assert.equal(calls, 2);
      assert.equal(store.failure, reason);
      assert.equal(store.translated, undefined);
      assert.equal(store.completed, 0);
      assert.equal(record.content, "old");
      assert.equal(record.sourceHash, "old-hash");
      assert.equal(JSON.stringify(logs).includes("private"), false);
    }
    globalThis.fetch = async () => Response.json(success);
    assert.equal(
      await translateScheduledSource(
        "fr",
        " ".repeat(15000) + "\n## next",
        "text/markdown",
        "test",
      ),
      " ".repeat(15000) + "\n translated ",
    );
  } finally {
    globalThis.fetch = original;
    console.error = log;
  }
});
