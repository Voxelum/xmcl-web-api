import { Hono } from "hono";
import { gte, lt } from "semver";
import { readLatest } from "../latestSnapshot.ts";
import { getLatest, latestRetryAfter, LatestUnavailable } from "../latest.ts";
import { getConfig } from "../config.ts";
import type { AppEnv } from "../types.ts";

// SignPath Foundation publisher used by the launcher's appx code-signing
// pipeline. Must match `PUBLISHER` in the launcher's build workflow.
const PUBLISHER =
  "CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US";

// Generates the AppInstaller manifest for the latest stable launcher release.
export function installerRoute(read = readLatest) {
  return new Hono<AppEnv>().get("/appinstaller", async (c) => {
    const origin = new URL(c.req.url).origin;
    const manifestUri = `${origin}/appinstaller`;
    c.header("Cache-Control", "no-store");
    try {
      const snapshot = await read(c.env);
      const latest = await getLatest(
        false,
        null,
        null,
        snapshot ? undefined : getConfig(c).GITHUB_PAT,
        {
          gte,
          lt,
        },
        snapshot,
      );
      const tag = latest.tag_name;
      const version = tag.startsWith("v") ? tag.substring(1) : tag;

      if (
        snapshot && (
          !/^v\d+\.\d+\.\d+$/.test(tag) ||
          version.split(".").some((part) => Number(part) > 65535) ||
          !latest.assets.some((asset) =>
            asset.name === `xmcl-${version}-win32-x64.appx` &&
            (!("state" in asset) || asset.state === "uploaded")
          )
        )
      ) throw new LatestUnavailable(503);

      const xml = `<?xml version="1.0" encoding="utf-8"?>
<AppInstaller
    xmlns="http://schemas.microsoft.com/appx/appinstaller/2018"
    Version="${version}.0"
    Uri="${manifestUri}" >
    <MainPackage
        Name="XMCL"
        Publisher="${PUBLISHER}"
        Version="${version}.0"
        ProcessorArchitecture="x64"
        Uri="${origin}/appx?version=${version}" />
    <UpdateSettings>
    </UpdateSettings>
</AppInstaller>`;

      return c.body(xml, 200, {
        "Content-Type": "application/appinstaller",
      });
    } catch (e) {
      const retry = latestRetryAfter(e);
      if (retry) c.header("Retry-After", retry);
      return c.text(
        "Manifest unavailable",
        e instanceof LatestUnavailable ? e.status : 503,
      );
    }
  });
}
export default installerRoute();
