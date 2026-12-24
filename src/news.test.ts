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
      calls++;
      return Promise.resolve(
        body ? Response.json(body) : new Response(null, { status: 503 }),
      );
    };
    const read = () => getNews("en");
    await assert.rejects(read, /503/);
    body = {
      locales: { en: [{ link: "https://example.com/news", title: "old" }] },
    };
    await read();
    time = 301000;
    body = { locales: { en: {} } };
    assert.equal((await read())[0].title, "old");
    await read();
    assert.equal(calls, 3);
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
