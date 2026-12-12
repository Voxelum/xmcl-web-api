import { githubUpstream } from "./githubUpstream.ts";

export interface NewsItem {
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

const XMCL_BLOG_BASE_URL = "https://xmcl.app";
const GITHUB_API_BASE = "https://api.github.com/repos/voxelum/xmcl-page/contents";
const GITHUB_RAW_BASE = "https://raw.githubusercontent.com/voxelum/xmcl-page/master";
const SUPPORTED_BLOG_LOCALES = ["en", "uk"] as const;
type BlogLocale = (typeof SUPPORTED_BLOG_LOCALES)[number];

const CATEGORY_ICONS: Record<string, string> = {
  release: "🚀",
  announcement: "📢",
  engineering: "⚙️",
  guide: "📖",
  community: "💬",
};

const IGNORED_IMAGE_PATTERNS = [
  /\/logo(?:\.[a-z0-9]+)?$/i,
  /favicon/i,
  /avatars\.githubusercontent\.com/i,
  /^https?:\/\/github\.com\/[^/]+\.png(?:\?.*)?$/i,
  /img\.shields\.io/i,
  /^data:image\/svg\+xml/i,
];

export function resolveBlogLocale(locale?: string | null): BlogLocale {
  if (!locale) return "en";
  const normalized = locale.trim().toLowerCase();
  if (
    normalized === "uk" ||
    normalized.startsWith("uk-") ||
    normalized.startsWith("uk_")
  ) {
    return "uk";
  }
  return "en";
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

export function parseFrontmatter(markdown: string): {
  data: Record<string, string>;
  body: string;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { data: {}, body: markdown };
  }
  const [, rawYaml, body] = match;
  const data: Record<string, string> = {};
  for (const line of rawYaml.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
    if (kv) {
      data[kv[1]] = unquoteYamlValue(kv[2]);
    }
  }
  return { data, body };
}

function resolveBlogUrl(raw: string, baseUrl = XMCL_BLOG_BASE_URL): string | null {
  try {
    return new URL(raw.trim(), baseUrl).toString();
  } catch {
    return null;
  }
}

export function extractBlogPostImages(
  body: string,
  cover?: string,
  baseUrl = XMCL_BLOG_BASE_URL,
  limit = 4,
): string[] {
  const seen = new Set<string>();
  const images: string[] = [];

  const addImage = (raw: string | undefined) => {
    if (!raw || images.length >= limit) return;
    const resolved = resolveBlogUrl(raw, baseUrl);
    if (!resolved) return;
    if (IGNORED_IMAGE_PATTERNS.some((pattern) => pattern.test(resolved))) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    images.push(resolved);
  };

  addImage(cover);

  // Extract Markdown images and HTML <img> tags in document order
  const combinedImgRegex =
    /!\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = combinedImgRegex.exec(body)) !== null && images.length < limit) {
    addImage(match[1] ?? match[2]);
  }

  return images;
}

function extractFallbackExcerpt(body: string): string {
  const cleaned = body
    .replace(/<PostDetail[^>]*>/gi, "")
    .replace(/<\/PostDetail>/gi, "")
    .replace(/:::[\s\S]*?:::/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^#+\s+.*$/gm, "")
    .replace(/[*_`~]/g, "");

  const firstParagraph = cleaned
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .find((p) => p.length > 0);

  if (!firstParagraph) return "";
  if (firstParagraph.length <= 260) return firstParagraph;
  return `${firstParagraph.slice(0, 257).trimEnd()}…`;
}

export function parseBlogPostMarkdown(
  markdown: string,
  slug: string,
  locale: BlogLocale,
  baseUrl = XMCL_BLOG_BASE_URL,
): NewsItem | null {
  const { data, body } = parseFrontmatter(markdown);
  const title = data.title?.trim();
  if (!title) return null;

  const category = data.category?.trim() || "Blog";
  const categoryIcon = CATEGORY_ICONS[category.toLowerCase()];
  const date = data.date?.trim() || "";
  const description = data.description?.trim() || extractFallbackExcerpt(body);
  const images = extractBlogPostImages(body, data.cover, baseUrl, 4);
  const link = `${baseUrl}/${locale}/blog/posts/${slug}`;

  return {
    title,
    category,
    categoryIcon,
    description,
    date,
    source: "xmcl",
    image: {
      url: images[0] ?? "",
      width: 0,
      height: 0,
    },
    images,
    link,
    author: data.author?.trim() || undefined,
  };
}

interface GitHubContentEntry {
  name: string;
  type: string;
}

async function listBlogPostSlugs(
  locale: BlogLocale,
  pat?: string,
): Promise<string[]> {
  const response = await githubUpstream.fetch(
    `${GITHUB_API_BASE}/src/${locale}/blog/posts`,
    {
      resource: "news",
      token: pat,
      freshForMs: 5 * 60_000,
      staleForMs: 60 * 60_000,
      cacheNotFoundForMs: 5 * 60_000,
    },
  );
  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(`Failed to list blog posts for ${locale}: ${response.status}`);
  }
  const entries = (await response.json()) as GitHubContentEntry[];
  return entries
    .filter((entry) => entry.type === "file" && entry.name.endsWith(".md"))
    .map((entry) => entry.name.slice(0, -3));
}

async function fetchBlogPost(
  locale: BlogLocale,
  slug: string,
  pat?: string,
): Promise<NewsItem | null> {
  const response = await githubUpstream.fetch(
    `${GITHUB_RAW_BASE}/src/${locale}/blog/posts/${slug}.md`,
    {
      resource: "news",
      token: pat,
      freshForMs: 10 * 60_000,
      staleForMs: 24 * 60 * 60_000,
      cacheNotFoundForMs: 5 * 60_000,
      api: false,
    },
  );
  if (!response.ok) {
    return null;
  }
  const markdown = await response.text();
  return parseBlogPostMarkdown(markdown, slug, locale);
}

export async function getNews(
  locale: string | null | undefined,
  pat: string | undefined,
  limit = 10,
): Promise<NewsItem[]> {
  const targetLocale = resolveBlogLocale(locale);
  const [enSlugs, localeSlugs] = await Promise.all([
    listBlogPostSlugs("en", pat),
    targetLocale !== "en" ? listBlogPostSlugs(targetLocale, pat) : Promise.resolve([]),
  ]);

  const localeSlugSet = new Set(localeSlugs);
  const allSlugs = Array.from(new Set([...localeSlugs, ...enSlugs]));

  const posts = await Promise.all(
    allSlugs.map(async (slug) => {
      const preferredLocale: BlogLocale =
        targetLocale !== "en" && localeSlugSet.has(slug) ? targetLocale : "en";
      const post = await fetchBlogPost(preferredLocale, slug, pat);
      if (post || preferredLocale === "en") {
        return post;
      }
      return fetchBlogPost("en", slug, pat);
    }),
  );

  const validPosts = posts.filter((item): item is NewsItem => item !== null);
  validPosts.sort((a, b) => {
    const timeA = Date.parse(a.date);
    const timeB = Date.parse(b.date);
    if (!Number.isNaN(timeA) && !Number.isNaN(timeB)) {
      return timeB - timeA;
    }
    return b.date.localeCompare(a.date);
  });

  return validPosts.slice(0, Math.max(1, Math.min(limit, 50)));
}
