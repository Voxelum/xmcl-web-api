import { Hono } from "hono";
import { gte, lt, valid } from "semver";
import { getLatest, latestRetryAfter, LatestUnavailable } from "../latest.ts";
import { readLatest } from "../latestSnapshot.ts";
import { getConfig } from "../config.ts";
import type { AppEnv } from "../types.ts";

export function latestRoute(read = readLatest) {
  return new Hono<AppEnv>().get("/latest", async (c) => {
    c.header("Cache-Control", "no-store");
    const preview = c.req.query("prerelease");
    const version = c.req.query("version") ?? null;
    if (version !== null && !valid(version)) {
      return c.json({ error: "Invalid version" }, 400);
    }
    try {
      const snapshot = await read(c.env);
      const result = await getLatest(
        preview !== undefined &&
          ["", "true", "1"].includes(preview.toLowerCase()),
        version,
        c.req.header("Accept-Language") ?? null,
        snapshot ? undefined : getConfig(c).GITHUB_PAT,
        { gte, lt },
        snapshot,
      );
      return c.json(result, 200, { Vary: "Accept-Language" });
    } catch (error) {
      const failure = error instanceof LatestUnavailable
        ? error
        : new LatestUnavailable(503);
      const retry = latestRetryAfter(failure);
      if (retry) c.header("Retry-After", retry);
      return c.json({ error: failure.message }, failure.status);
    }
  });
}
export default latestRoute();
