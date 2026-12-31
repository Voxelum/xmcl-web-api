import { Hono } from "hono";
import { getNews, newsCacheControl } from "../news.ts";
import type { AppEnv } from "../types.ts";

export default new Hono<AppEnv>().get("/news", async (c) => {
  const locale =
    c.req.query("locale") ??
    c.req.header("accept-language")?.split(",")[0]?.trim() ??
    null;
  const rawLimit = Number(c.req.query("limit") ?? "10");
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 10;

  try {
    const result = await getNews(locale, limit, undefined, c.get("waitUntil"));
    return c.json(result, 200, {
      "Cache-Control": newsCacheControl(),
      Vary: "Accept-Language",
    });
  } catch (e) {
    console.warn({
      event: "news.feed.unavailable",
      errorName: e instanceof Error ? e.name : "UnknownError",
    });
    return c.json(
      { error: "news_feed_unavailable" },
      503,
      { "Retry-After": "60", "Cache-Control": "no-store" },
    );
  }
});
