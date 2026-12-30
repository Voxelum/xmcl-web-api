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
