export interface NewsItem {
  slug?: string;
  title: string;
  category: string;
  categoryIcon?: string;
  description: string;
  date: string;
  source: "xmcl";
  image: {
    url: string;
    width: number;
    height: number;
  };
  images: string[];
  link: string;
  author?: string;
}

export interface BlogFeedManifest {
  generatedAt?: string;
  defaultLocale?: string;
  locales: Record<string, NewsItem[]>;
}

const XMCL_BLOG_FEED_URL = "https://xmcl.app/blog-feed.json";
const FEED_FRESH_MS = 5 * 60_000;
const FEED_STALE_MS = 60 * 60_000;

interface CachedFeed {
  manifest: BlogFeedManifest;
  freshUntil: number;
  staleUntil: number;
}

let retryAfter = 0;
let cachedFeed: CachedFeed | null = null;
let inFlightFeed: Promise<BlogFeedManifest> | null = null;

export function clearNewsCache(): void {
  retryAfter = 0;
  cachedFeed = null;
  inFlightFeed = null;
}

export function resolveNewsLocale(
  locale: string | null | undefined,
  availableLocales: string[],
  defaultLocale = "en",
): string {
  const available = new Map(
    availableLocales.map((loc) => [loc.toLowerCase(), loc]),
  );
  if (locale) {
    const normalized = locale.trim().toLowerCase().replace(/_/g, "-");
    const exact = available.get(normalized);
    if (exact) return exact;

    const base = normalized.split("-")[0];
    const baseMatch = available.get(base);
    if (baseMatch) return baseMatch;
  }
  return available.get(defaultLocale.toLowerCase()) ?? availableLocales[0] ?? defaultLocale;
}

function validateFeed(manifest: BlogFeedManifest) {
  if (
    !manifest?.locales || typeof manifest.locales !== "object" ||
    Array.isArray(manifest.locales) ||
    !Object.keys(manifest.locales).length ||
    !Object.values(manifest.locales).every((items) =>
      Array.isArray(items) && items.every((item) =>
        typeof item?.title === "string" && item.title.trim().length > 0 &&
        typeof item.link === "string" && item.link.trim().length > 0
      )
    ) ||
    (manifest.defaultLocale != null && typeof manifest.defaultLocale !== "string")
  ) {
    throw new Error("Invalid XMCL blog feed manifest");
  }
}

type Defer = (work: Promise<unknown>) => void;
const snapshotKey = "https://api.xmcl.app/__news/validated-v1";

// A separate named cache keeps validated data independent of fetch's HTTP cache.
async function boundedSnapshot(now: () => number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readSnapshot(now),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Snapshot lookup timed out")), 250);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readSnapshot(now: () => number): Promise<CachedFeed | null> {
  const cache = await caches.open("news-v1");
  const response = await cache.match(snapshotKey);
  if (!response || response.status !== 200) return null;
  const { savedAt, manifest } = await response.json() as { savedAt: number; manifest: BlogFeedManifest };
  const time = now();
  if (!Number.isSafeInteger(savedAt) || savedAt > time || time >= savedAt + FEED_STALE_MS) return null;
  validateFeed(manifest);
  return { manifest, freshUntil: savedAt + FEED_FRESH_MS, staleUntil: savedAt + FEED_STALE_MS };
}

async function saveSnapshot(manifest: BlogFeedManifest, savedAt: number) {
  const cache = await caches.open("news-v1");
  await cache.put(snapshotKey, Response.json({ savedAt, manifest }, {
    headers: { "Cache-Control": `public, max-age=${FEED_STALE_MS / 1000}` },
  }));
}

async function fetchBlogFeedManifest(
  feedUrl = XMCL_BLOG_FEED_URL,
  now: () => number = Date.now,
  defer?: Defer,
): Promise<BlogFeedManifest> {
  const current = now();
  if (cachedFeed && current < cachedFeed.freshUntil) {
    return cachedFeed.manifest;
  }

  if (current < retryAfter) {
    const error = new Error("News feed refresh cooling down");
    error.name = "NewsCooldownError";
    throw error;
  }

  if (!inFlightFeed) {
    const started = now();
    const cacheState = !cachedFeed ? "cold" : current < cachedFeed.staleUntil ? "stale" : "expired";
    let snapshot = "disabled";
    let edgeStatus = "unknown";
    let stage = "fetch";
    let status: number | undefined;
    let attempts = 0;
    inFlightFeed = (async () => {
      const shared = defer && feedUrl === XMCL_BLOG_FEED_URL && typeof caches !== "undefined";
      if (shared && cacheState !== "stale") {
        try {
          const entry = await boundedSnapshot(now);
          snapshot = !entry ? "miss" : now() < entry.freshUntil ? "fresh" : "stale";
          if (entry) {
            cachedFeed = entry;
            if (snapshot === "fresh") {
              console.info({ event: "news.feed.snapshot_hit", snapshot });
              return entry.manifest;
            }
          }
        } catch {
          snapshot = "invalid_or_error";
        }
      }
      const signal = AbortSignal.timeout(5000);
      const request = async () => {
        attempts++;
        stage = "fetch";
        status = undefined;
        edgeStatus = "unknown";
        // Only validated snapshots may be reused across isolates.
        const response = await fetch(feedUrl, {
          cache: "no-store",
          headers: { Accept: "application/json" }, signal,
        });
        status = response.status;
        const cf = response.headers.get("cf-cache-status")?.toUpperCase() ?? "";
        edgeStatus = /^(HIT|MISS|DYNAMIC|BYPASS|EXPIRED|STALE|REVALIDATED|UPDATING)$/.test(cf) ? cf : "unknown";
        if (!response.ok) {
          stage = "http";
          await response.body?.cancel();
          throw new Error(`Failed to fetch XMCL blog feed: ${status}`);
        }
        if (status !== 200 || /^(STALE|UPDATING|HIT)$/.test(edgeStatus) ||
          !/^0+$/.test(response.headers.get("age") ?? "0")) {
          stage = "freshness";
          await response.body?.cancel();
          throw new Error("Unconfirmed news feed freshness");
        }
        return response;
      };
      const response = await request().catch((error) => {
        // One shared retry only when no usable snapshot exists.
        if (snapshot === "stale" || cacheState === "stale" || signal.aborted || error?.name === "TimeoutError" ||
          (status !== undefined && ![502, 503, 504].includes(status))) throw error;
        return request();
      });
      stage = "decode";
      const manifest = (await response.json()) as BlogFeedManifest;
      stage = "validate";
      validateFeed(manifest);
      const ts = now();
      cachedFeed = {
        manifest,
        freshUntil: ts + FEED_FRESH_MS,
        staleUntil: ts + FEED_STALE_MS,
      };
      if (shared) {
        console.info({ event: "news.feed.refreshed", snapshot, edgeStatus });
        defer(saveSnapshot(manifest, ts).catch(() => {
          console.warn({ event: "news.feed.snapshot_write_failed" });
        }));
      }
      return manifest;
    })().catch((error) => {
      // Suppress sequential cold bursts without caching an error response.
      const failedAt = now();
      const stale = cachedFeed && failedAt < cachedFeed.staleUntil;
      retryAfter = stale ? 0 : failedAt + 5_000;
      if (cachedFeed && stale) {
        cachedFeed.freshUntil = Math.min(failedAt + 60_000, cachedFeed.staleUntil);
      }
      console.warn({
        event: "news.feed.refresh_failed",
        snapshot, edgeStatus, cacheState, stage, status, attempts, cooldownMs: stale ? 0 : 5000, elapsedMs: failedAt - started,
        fallback: stale ? "stale" : "none",
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    }).finally(() => {
      inFlightFeed = null;
    });
  }

  try {
    return await inFlightFeed;
  } catch (error) {
    if (cachedFeed && now() < cachedFeed.staleUntil) {
      return cachedFeed.manifest;
    }
    throw error;
  }
}

// Bound downstream reuse by the original feed lifetime, including stale responses.
export function newsCacheControl() {
  const remaining = Math.max(0, Math.floor(((cachedFeed?.staleUntil ?? 0) - Date.now()) / 1000));
  if (!remaining) return "no-store";
  const fresh = Math.min(300, remaining);
  return `public, max-age=${fresh}, stale-while-revalidate=${remaining - fresh}`;
}

export async function getNews(
  locale: string | null | undefined,
  limit = 10,
  feedUrl = XMCL_BLOG_FEED_URL,
  defer?: Defer,
): Promise<NewsItem[]> {
  const manifest = await fetchBlogFeedManifest(feedUrl, Date.now, defer);
  const availableLocales = Object.keys(manifest.locales);
  if (availableLocales.length === 0) {
    return [];
  }

  const resolvedLocale = resolveNewsLocale(
    locale,
    availableLocales,
    manifest.defaultLocale ?? "en",
  );
  const items = manifest.locales[resolvedLocale] ?? [];
  return items.slice(0, Math.max(1, Math.min(limit, 50)));
}
