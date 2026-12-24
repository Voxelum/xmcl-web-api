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

let cachedFeed: CachedFeed | null = null;
let inFlightFeed: Promise<BlogFeedManifest> | null = null;

export function clearNewsCache(): void {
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

async function fetchBlogFeedManifest(
  feedUrl = XMCL_BLOG_FEED_URL,
  now: () => number = Date.now,
): Promise<BlogFeedManifest> {
  const current = now();
  if (cachedFeed && current < cachedFeed.freshUntil) {
    return cachedFeed.manifest;
  }

  if (!inFlightFeed) {
    inFlightFeed = (async () => {
      const response = await fetch(feedUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch XMCL blog feed: ${response.status}`);
      }
      const manifest = (await response.json()) as BlogFeedManifest;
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
      const ts = now();
      cachedFeed = {
        manifest,
        freshUntil: ts + FEED_FRESH_MS,
        staleUntil: ts + FEED_STALE_MS,
      };
      return manifest;
    })().catch((error) => {
      // Back off only with a usable snapshot; never extend its hard expiry.
      const failedAt = now();
      const stale = cachedFeed && failedAt < cachedFeed.staleUntil;
      if (cachedFeed && stale) {
        cachedFeed.freshUntil = Math.min(failedAt + 60_000, cachedFeed.staleUntil);
      }
      console.warn({
        event: "news.feed.refresh_failed",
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
): Promise<NewsItem[]> {
  const manifest = await fetchBlogFeedManifest(feedUrl);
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
