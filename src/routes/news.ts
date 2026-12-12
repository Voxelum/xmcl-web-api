import { Hono } from "hono";
import { getNews } from "../news.ts";
import { getConfig } from "../config.ts";
import type { AppEnv } from "../types.ts";

export default new Hono<AppEnv>().get("/news", async (c) => {
  const locale =
    c.req.query("locale") ??
    c.req.header("accept-language")?.split(",")[0]?.trim() ??
    null;
  const rawLimit = Number(c.req.query("limit") ?? "10");
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 10;

  try {
    const result = await getNews(locale, getConfig(c).GITHUB_PAT, limit);
    return c.json(result, 200, {
      "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
      Vary: "Accept-Language",
    });
  } catch (e) {
    console.warn({
      event: "github.route.unavailable",
      resource: "news",
      errorName: e instanceof Error ? e.name : "UnknownError",
    });
    return c.json(
      { error: "github_upstream_unavailable" },
      503,
      { "Retry-After": "60" },
    );
  }
});
