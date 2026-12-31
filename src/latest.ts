import { githubUpstream, GitHubUpstreamError } from "./githubUpstream.ts";
import type { readLatest } from "./latestSnapshot.ts";
import { prerelease, rcompare, valid } from "semver";

export class LatestUnavailable extends Error {
  constructor(readonly status: 404 | 503, readonly retryAt?: number) {
    super(
      status === 404 ? "No compatible release" : "Release service unavailable",
    );
  }
}

// Advertise only the remaining duration of a locally enforced release cooldown.
// Never forward raw headers or infer a retry time from arbitrary thrown objects.
export function latestRetryAfter(error: unknown): string | undefined {
  if (
    !(error instanceof LatestUnavailable) || error.status !== 503 ||
    error.retryAt === undefined || !Number.isSafeInteger(error.retryAt)
  ) return;
  const seconds = Math.ceil((error.retryAt - Date.now()) / 1000);
  if (seconds > 0 && seconds <= 3600) return String(seconds);
}

export interface GithubReleaseItem {
  tag_name: string;
  prerelease: boolean;
  body: string;
  assets: Array<{
    name: string;
    browser_download_url: string;
  }>;
  draft: boolean;
}

export async function getLatest(
  includePrerelease: boolean,
  version: string | null,
  langs: string | null,
  pat: string | undefined,
  { gte, lt }: {
    gte: (a: string, b: string) => boolean;
    lt: (a: string, b: string) => boolean;
  },
  snapshot?: Awaited<ReturnType<typeof readLatest>>,
) {
  let stage = "fetch";
  let status: number | undefined;
  try {
    let items: GithubReleaseItem[];
    if (snapshot && !snapshot.complete) throw new LatestUnavailable(503);
    if (snapshot) items = snapshot.releases;
    else {
      const response = await githubUpstream.fetch(
        "https://api.github.com/repos/voxelum/x-minecraft-launcher/releases?per_page=5",
        {
          resource: "releases",
          token: pat,
          freshForMs: 5 * 60_000,
          staleForMs: 24 * 60 * 60_000,
        },
      );
      if (!response.ok) {
        stage = "http";
        status = response.status;
        throw new LatestUnavailable(503);
      }
      stage = "decode";
      items = await response.json();
    }
    const lang = langs?.toLowerCase().match(/(?:^|,)\s*(zh|en)\b/)?.[1];
    const releases = items.filter((r) =>
      !r.draft && valid(r.tag_name) &&
      (includePrerelease || (!r.prerelease && !prerelease(r.tag_name)))
    );
    stage = "compare";
    const recent = releases.filter((r) => !version || gte(r.tag_name, version))
      .sort((a, b) => rcompare(a.tag_name, b.tag_name));
    if (!recent.length) {
      stage = "no_match";
      if (
        snapshot &&
        (!snapshot.complete || !(Date.now() - snapshot.verifiedAt <= 300000))
      ) throw new LatestUnavailable(503);
      throw new LatestUnavailable(404);
    }
    const latest = { ...recent[0] };
    if (!version) return latest;
    stage = "assets";
    if (lt(version, "0.62.0")) {
      latest.assets = latest.assets.filter((a) =>
        !/asar(?:\.gz)?$/i.test(a.name)
      );
    }
    stage = "changelog";
    // reset body
    const changelogs: string[] = [];

    for (const r of recent) {
      const v = r.tag_name.startsWith("v")
        ? r.tag_name.substring(1)
        : r.tag_name;
      if (snapshot) {
        changelogs.push(
          (lang && snapshot.notes[`${lang}:${r.tag_name}`]) || r.body,
        );
        continue;
      }
      if (lang) {
        try {
          const response = await githubUpstream.fetch(
            `https://raw.githubusercontent.com/voxelum/xmcl-page/master/src/${lang}/changelogs/${v}.md`,
            {
              resource: "release_changelog",
              freshForMs: 60 * 60_000,
              staleForMs: 24 * 60 * 60_000,
              cacheNotFoundForMs: 6 * 60 * 60_000,
              api: false,
            },
          );
          if (!response.ok) throw new Error("Changelog is unavailable");
          const markdown = await response.text();
          const content = markdown.substring(markdown.lastIndexOf("---") + 4);
          changelogs.push(content);
        } catch {
          changelogs.push(r.body);
        }
      } else {
        changelogs.push(r.body);
      }
    }

    // Hint Winodws appx user won't have update soon and suggest user to use zip
    // The reason is the code sign certificate is outdated for appx and developer team need to renew it
    if (lt(version, "0.40.0")) {
      if (lang === "zh") {
        changelogs.unshift(
          `# 注意 (Windows 用户)`,
          `如果您是通过 Appx 或 AppInstaller 安装的启动器，请注意：`,
          `由于证书过期，您将不会很快收到最新更新。建议您下载 zip 包并手动安装。`,
          `点击[这个链接](https://docs.xmcl.app/zh/guide/appx-migrate)查看如何迁移数据。`,
        );
      } else {
        changelogs.unshift(
          `# Notice (Windows User)`,
          `If you installed the launcher via Appx or AppInstaller, please be aware:`,
          `You won't receive the latest updates soon due to the certificate expiration. It's suggested to download the zip package and install it manually.`,
          `Click [this link](https://docs.xmcl.app/en/guide/appx-migrate) to see how to migrate your data.`,
        );
      }
    }

    latest.body = changelogs.join("\n\n");

    return latest;
  } catch (error) {
    const upstream =
      stage === "fetch" && !snapshot && error instanceof GitHubUpstreamError
        ? error
        : undefined;
    const cause = upstream &&
        [
          "host_cooldown",
          "entry_cooldown",
          "capacity",
          "http",
          "transport",
          "timeout",
          "body",
        ].includes(upstream.failure)
      ? upstream.failure
      : undefined;
    console.error("latest_failed", {
      stage,
      ...(stage === "fetch"
        ? {
          failure: snapshot ? "snapshot_incomplete" : cause ?? "unexpected",
          ...(upstream && Number.isInteger(upstream.status) &&
              upstream.status >= 400 && upstream.status <= 599
            ? { failureStatus: upstream.status }
            : {}),
        }
        : {}),
      ...(status === undefined ? {} : { status }),
    });
    if (upstream) {
      throw new LatestUnavailable(
        503,
        !cause || cause === "capacity" ? undefined : upstream.retryAt,
      );
    }
    if (error instanceof LatestUnavailable) throw error;
    if (["fetch", "http", "decode"].includes(stage)) {
      throw new LatestUnavailable(503);
    }
    throw error;
  }
}
