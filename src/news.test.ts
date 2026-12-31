import assert from "node:assert/strict";
import { clearNewsCache, getNews, newsCacheControl } from "./news.ts";

Deno.test("news: cold failure, stale backoff, recovery and hard expiry", async () => {
  const original = globalThis.fetch;
  const now = Date.now;
  let time = 0;
  let calls = 0;
  let body: unknown = null;
  clearNewsCache();
  try {
    Date.now = () => time;
    globalThis.fetch = (_, init) => {
      assert.ok(init?.signal);
      assert.equal(init.cache, "no-store");
      assert.ok(!("cf" in init));
      calls++;
      return Promise.resolve(
        body ? Response.json(body) : new Response(null, { status: 503 }),
      );
    };
    const read = () => getNews("en");
    await assert.rejects(read, /503/);
    time += 5000;
    body = {
      locales: { en: [{ link: "https://example.com/news", title: "old" }] },
    };
    await read();
    time += 301000;
    body = { locales: { en: {} } };
    assert.equal((await read())[0].title, "old");
    await read();
    assert.equal(calls, 4);
    time += 60000;
    body = {
      locales: { en: [{ link: "https://example.com/news", title: "new" }] },
    };
    assert.equal((await read())[0].title, "new");
    body = { locales: { en: [null] } };
    time += 3599999;
    assert.equal((await read())[0].title, "new");
    assert.equal(newsCacheControl(), "no-store");
    body = null;
    time++;
    await assert.rejects(read, /503/);
  } finally {
    globalThis.fetch = original;
    Date.now = now;
    clearNewsCache();
  }
});

Deno.test("news: distinguish HTTP rejection, decode and invalid manifest without logging payload", async () => {
  const original = globalThis.fetch;
  const warn = console.warn;
  const logs: Array<Record<string, unknown>> = [];
  clearNewsCache();
  try {
    console.warn = (line) => logs.push(line);
    for (const [response, stage] of [
      [new Response("private", { status: 403 }), "http"],
      [new Response("private"), "decode"],
      [Response.json({ locales: { en: [{ title: "private" }] } }), "validate"],
    ] as const) {
      clearNewsCache();
      globalThis.fetch = async () => response;
      await assert.rejects(() => getNews("en"));
      const row = logs.pop()!;
      assert.equal(row.stage, stage);
      assert.equal(row.status, response.status);
      assert.equal(row.attempts, 1);
      assert.equal(row.cacheState, "cold");
      assert.ok(!JSON.stringify(row).includes("private"));
    }
  } finally {
    console.warn = warn;
    globalThis.fetch = original;
    clearNewsCache();
  }
});

Deno.test("news: concurrent cold timeout shares a flight and backs off until recovery", async () => {
  const original = globalThis.fetch;
  const clock = Date.now;
  let time = clock();
  let calls = 0;
  clearNewsCache();
  try {
    Date.now = () => time;
    globalThis.fetch = async () => {
      calls++;
      throw new DOMException("deadline", "TimeoutError");
    };
    const reads = await Promise.allSettled([getNews("en"), getNews("fr")]);
    assert.ok(reads.every((r) => r.status === "rejected"));
    assert.equal(calls, 1);
    await assert.rejects(() => getNews("en"));
    assert.equal(calls, 1);
    time += 5000;
    globalThis.fetch = async () => Response.json({ locales: { en: [] } });
    assert.deepEqual(await getNews("en"), []);
  } finally {
    globalThis.fetch = original;
    Date.now = clock;
    clearNewsCache();
  }
});

Deno.test("news: cached upstream responses never extend the original hour", async () => {
  const original = globalThis.fetch;
  const clock = Date.now;
  let time = 0;
  Date.now = () => time;
  try {
    for (const [key, value] of [["cf-cache-status", "STALE"], ["cf-cache-status", "UPDATING"], ["cf-cache-status", "HIT"], ["age", "1"]]) {
      clearNewsCache();
      time = 0;
      globalThis.fetch = async () => Response.json({ locales: { en: [{ title: time ? "cached" : "original", link: "https://example.org" }] } }, { headers: time ? { [key]: value } : {} });
      await getNews("en");
      time = 3599999;
      assert.equal((await getNews("en"))[0].title, "original");
      time++;
      await assert.rejects(() => getNews("en"), /freshness/);
    }
  } finally {
    Date.now = clock;
    globalThis.fetch = original;
    clearNewsCache();
  }
});
