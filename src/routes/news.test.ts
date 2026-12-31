import assert from "node:assert/strict";
import { createApp } from "../app.ts";
import { clearNewsCache, resolveNewsLocale } from "../news.ts";

Deno.test("resolveNewsLocale matches exact, base language, and falls back to default", () => {
  const locales = ["en", "uk", "de", "zh-TW"];
  assert.equal(resolveNewsLocale("uk", locales), "uk");
  assert.equal(resolveNewsLocale("uk-UA", locales), "uk");
  assert.equal(resolveNewsLocale("UK_UA", locales), "uk");
  assert.equal(resolveNewsLocale("zh-TW", locales), "zh-TW");
  assert.equal(resolveNewsLocale("zh_tw", locales), "zh-TW");
  assert.equal(resolveNewsLocale("fr-FR", locales), "en");
  assert.equal(resolveNewsLocale(null, locales), "en");
});

Deno.test("GET /news serves localized blog posts from static xmcl.app/blog-feed.json", async () => {
  clearNewsCache();
  const original = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = (input: Request | URL | string) => {
    fetchCount++;
    const url = new URL(
      input instanceof URL
        ? input
        : typeof input === "string"
        ? input
        : input.url,
    );
    assert.equal(url.toString(), "https://xmcl.app/blog-feed.json");
    return Promise.resolve(
      Response.json({
        generatedAt: "2026-12-12T00:00:00.000Z",
        defaultLocale: "en",
        locales: {
          en: [
            {
              slug: "v0-76-0-release",
              title: "XMCL v0.76.0: Global Theme Customization",
              category: "Release",
              categoryIcon: "🚀",
              description: "English description",
              date: "2026-12-10",
              source: "xmcl",
              image: {
                url: "https://xmcl.app/blog/v0-76-0/settings-sidebar.png",
                width: 0,
                height: 0,
              },
              images: [
                "https://xmcl.app/blog/v0-76-0/settings-sidebar.png",
                "https://xmcl.app/blog/v0-76-0/settings-theme.png",
              ],
              link: "https://xmcl.app/en/blog/posts/v0-76-0-release",
              author: "BANSAFAn",
            },
          ],
          uk: [
            {
              slug: "v0-76-0-release",
              title: "XMCL v0.76.0: Українська",
              category: "Release",
              categoryIcon: "🚀",
              description: "Опис релізу",
              date: "2026-12-10",
              source: "xmcl",
              image: {
                url: "https://xmcl.app/blog/v0-76-0/settings-sidebar.png",
                width: 0,
                height: 0,
              },
              images: ["https://xmcl.app/blog/v0-76-0/settings-sidebar.png"],
              link: "https://xmcl.app/uk/blog/posts/v0-76-0-release",
              author: "BANSAFAn",
            },
            {
              slug: "english-only",
              title: "English Fallback Post",
              category: "Announcement",
              description: "Only in English",
              date: "2026-11-01",
              source: "xmcl",
              image: { url: "", width: 0, height: 0 },
              images: [],
              link: "https://xmcl.app/en/blog/posts/english-only",
            },
          ],
        },
      }),
    );
  };

  try {
    const app = createApp();
    const ukRes = await app.request("/news?locale=uk-UA");
    assert.equal(ukRes.status, 200);
    const ttl = /^public, max-age=300, stale-while-revalidate=(\d+)$/.exec(
      ukRes.headers.get("cache-control") ?? "",
    );
    assert.ok(ttl && Number(ttl[1]) <= 3300);
    assert.equal(ukRes.headers.get("vary"), "Accept-Language");

    const ukItems = await ukRes.json();
    assert.equal(ukItems.length, 2);
    assert.equal(ukItems[0].title, "XMCL v0.76.0: Українська");
    assert.equal(ukItems[1].title, "English Fallback Post");

    // Second request uses isolate cache without hitting upstream again
    const enRes = await app.request("/news?locale=fr-FR&limit=1");
    assert.equal(enRes.status, 200);
    const enItems = await enRes.json();
    assert.equal(enItems.length, 1);
    assert.equal(enItems[0].title, "XMCL v0.76.0: Global Theme Customization");
    assert.equal(fetchCount, 1);
  } finally {
    globalThis.fetch = original;
    clearNewsCache();
  }
});

Deno.test("news: cold outage is not cached and transient failure retries", async () => {
  const original = globalThis.fetch;
  const clock = Date.now;
  let now = clock();
  Date.now = () => now;
  let calls = 0;
  clearNewsCache();
  try {
    globalThis.fetch = async () => ++calls < 4
      ? new Response(null, { status: 503 })
      : Response.json({ locales: { en: [{ title: "ok", link: "/post" }] } });
    const app = createApp();
    const first = await app.request("/news");
    assert.equal(first.status, 503);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(first.headers.get("retry-after"), "60");
    assert.deepEqual(await first.json(), { error: "news_feed_unavailable" });
    now += 4999;
    assert.equal((await app.request("/news")).status, 503);
    assert.equal(calls, 2);
    now++;
    const next = await app.request("/news");
    assert.equal((await next.json())[0].title, "ok");
    assert.equal(calls, 4);
  } finally {
    Date.now = clock;
    globalThis.fetch = original;
    clearNewsCache();
  }
});

Deno.test("news: validated edge snapshots survive isolate loss but not hard expiry or corruption", async () => {
  const original = globalThis.fetch;
  const clock = Date.now;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const work: Promise<unknown>[] = [];
  let now = clock();
  let stored = "";
  let writes = 0;
  let calls = 0;
  let broken = false;
  const app = createApp((app) => app.use("*", async (c, next) => {
    c.set("waitUntil", (task) => { work.push(task); });
    await next();
  }));
  clearNewsCache();
  try {
    Date.now = () => now;
    Object.defineProperty(globalThis, "caches", { configurable: true, value: {
      open: async () => ({
        match: async () => {
          if (broken) throw new Error("cache offline");
          return stored ? new Response(stored) : undefined;
        },
        put: async (_key: string, response: Response) => {
          if (broken) throw new Error("cache offline");
          writes++;
          stored = await response.text();
        },
      }),
    } });
    const good = () => Response.json({ locales: {
      en: [{ title: "hello", link: "/en" }], fr: [{ title: "salut", link: "/fr" }],
    } });
    globalThis.fetch = async () => ++calls === 1 ? good() : new Response(null, { status: 503 });
    assert.equal((await app.request("/news")).status, 200);
    await Promise.all(work);
    assert.equal(writes, 1);
    clearNewsCache();
    assert.equal((await (await app.request("/news?locale=fr")).json())[0].title, "salut");
    assert.equal(calls, 1);
    clearNewsCache();
    now += 3599000;
    const stale = await app.request("/news?locale=en");
    assert.equal((await stale.json())[0].title, "hello");
    assert.equal(stale.headers.get("cache-control"), "public, max-age=1, stale-while-revalidate=0");
    assert.equal(calls, 2);
    now += 1000;
    for (const payload of [stored, "bad", JSON.stringify({ savedAt: now, manifest: { locales: { en: [null] } } }),
      JSON.stringify({ savedAt: now + 1, manifest: { locales: { en: [] } } })]) {
      clearNewsCache();
      stored = payload;
      const unavailable = await app.request("/news");
      assert.equal(unavailable.status, 503);
      assert.equal(unavailable.headers.get("cache-control"), "no-store");
    }
    assert.equal(writes, 1);
    clearNewsCache();
    broken = true;
    globalThis.fetch = async () => good();
    assert.equal((await app.request("/news")).status, 200);
    await Promise.all(work);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "caches", descriptor);
    else Reflect.deleteProperty(globalThis, "caches");
    globalThis.fetch = original;
    Date.now = clock;
    clearNewsCache();
  }
});
