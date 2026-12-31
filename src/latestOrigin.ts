import { prerelease, rcompare, valid } from "semver";
import type { GithubReleaseItem } from "./latest.ts";

const repo = "voxelum/x-minecraft-launcher";
const api = `https://api.github.com/repos/${repo}`;
const max = 8 * 1024 * 1024;
type Page = {
  etag?: string;
  more: boolean;
  full: boolean;
  items: GithubReleaseItem[];
};
export type OriginState = {
  pages: Page[];
  notes: Record<string, string>;
  authenticated: boolean;
  cursor?: number;
  checkedNotesAt?: number;
  fetchedAt?: Record<string, number>;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid latest origin");
}
function fields(row: Record<string, unknown>, keys: string) {
  return Object.fromEntries(
    keys.split(" ").filter((k) =>
      ["string", "number", "boolean"].includes(typeof row[k])
    ).map((k) => [k, row[k]]),
  );
}
function parse(rows: unknown) {
  check(Array.isArray(rows) && rows.length <= 30);
  const items: GithubReleaseItem[] = [];
  for (const r of rows) {
    check(typeof r?.draft === "boolean");
    if (r.draft) continue;
    const tag_name = r.tag_name;
    check(
      typeof tag_name === "string" && tag_name.length &&
        typeof r.prerelease === "boolean" && Array.isArray(r.assets) &&
        (typeof r.body === "string" || r.body === null),
    );
    if (!valid(tag_name)) continue;
    const assets = r.assets.filter((a: Record<string, unknown>) =>
      a.state === undefined || a.state === "uploaded"
    ).map((a: Record<string, unknown>) => {
      const { name, browser_download_url } = a;
      check(
        typeof name === "string" && name && !/[\\/]/.test(name) &&
          typeof browser_download_url === "string",
      );
      const url = new URL(browser_download_url);
      check(
        url.origin === "https://github.com" && !url.username && !url.password &&
          !url.search && !url.hash &&
          decodeURIComponent(url.pathname).replace(
              /^\/voxelum\/x-minecraft-launcher\//i,
              `/${repo}/`,
            ) ===
            `/${repo}/releases/download/${tag_name}/${name}`,
      );
      return {
        ...fields(
          a,
          "id url size digest content_type state created_at updated_at label",
        ),
        name,
        browser_download_url,
      };
    });
    items.push({
      ...fields(
        r,
        "id name url html_url created_at updated_at published_at target_commitish zipball_url tarball_url",
      ),
      tag_name,
      assets,
      body: r.body ?? "",
      draft: false,
      prerelease: r.prerelease,
    });
  }
  return compact(items);
}
// Same stable tie order as getLatest. Never strip a page winner in place:
// a different page can withdraw its winner while this page returns 304.
function compact(items: GithubReleaseItem[]) {
  const sorted = [...items].sort((a, b) => rcompare(a.tag_name, b.tag_name));
  const stable = sorted.find((r) => !r.prerelease && !prerelease(r.tag_name));
  return items.map((r) =>
    r === sorted[0] || r === stable ? r : { ...r, assets: [] }
  );
}
async function text(r: Response, limit: number) {
  const reader = r.body?.getReader();
  check(reader);
  const decoder = new TextDecoder("utf8", { fatal: true });
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    limit -= value.length;
    if (limit < 0) {
      void reader.cancel();
      throw new Error("Origin too large");
    }
    out += decoder.decode(value, { stream: true });
  }
}
type Denial = "primary" | "secondary" | "permission" | "policy" | "unknown";
type Detail =
  | "none"
  | "quota"
  | "secondary"
  | "sso"
  | "policy"
  | "permission"
  | "user_agent"
  | "account"
  | "blocked"
  | "credentials"
  | "integration"
  | "network"
  | "rate_message"
  | "legal"
  | "access"
  | "rate_abuse"
  | "token_lifetime";
type Shape =
  | "not_read"
  | "empty"
  | "unreadable"
  | "text"
  | "html"
  | "json"
  | "json_message";
function classify(message: string): [Denial, Detail] {
  if (/secondary rate limit|abuse detection mechanism/i.test(message)) {
    return ["secondary", "secondary"];
  }
  if (/user.agent/i.test(message)) return ["unknown", "user_agent"];
  if (/rate limit/i.test(message)) return ["unknown", "rate_message"];
  if (/ip allow list|ip address|network access/i.test(message)) {
    return ["policy", "network"];
  }
  if (/saml|single sign.on/i.test(message)) return ["policy", "sso"];
  if (/lifetime|expiration|expires in/i.test(message)) {
    return ["policy", "token_lifetime"];
  }
  if (
    /organization .*policy|personal access token.*(?:restricted|forbidden)|blocked by .*policy|oauth app access restrictions|organization has (?:enabled|disabled)/i
      .test(message)
  ) return ["policy", "policy"];
  if (
    /account (?:is |has been )?(?:flagged|suspended|disabled)|verify your email|email address must be verified/i
      .test(message)
  ) return ["policy", "account"];
  if (
    /resource not accessible|insufficient permissions|must have .* access|not permitted to access/i
      .test(message)
  ) return ["permission", "permission"];
  if (/bad credentials|requires authentication|invalid token/i.test(message)) {
    return ["permission", "credentials"];
  }
  if (/integration|github app/i.test(message)) {
    return ["unknown", "integration"];
  }
  if (/trade controls|legal restrictions|sanctions/i.test(message)) {
    return ["policy", "legal"];
  }
  if (/abuse|spam/i.test(message)) return ["unknown", "rate_abuse"];
  if (/blocked|suspended|restricted/i.test(message)) {
    return ["unknown", "blocked"];
  }
  if (/forbidden|access denied|access to this|not authorized/i.test(message)) {
    return ["unknown", "access"];
  }
  return ["unknown", "none"];
}
export class LatestDenied extends Error {
  constructor(
    readonly retryAfterMs: number,
    readonly denial: Denial,
    readonly githubMarker: boolean,
    readonly quotaEmpty: boolean,
    readonly retryHeader: boolean,
    readonly detail: Detail,
    readonly shape: Shape,
    readonly quotaState: "empty" | "positive" | "absent" | "invalid",
    readonly apiVersionMarker: boolean,
  ) {
    super("Latest origin denied");
  }
}

// Only booleans and fixed categories cross this boundary. Never attach an
// upstream exception, response, request identifier or arbitrary text.
async function denied(r: Response, retryAfterMs: number) {
  const githubMarker = r.headers.has("x-github-request-id") ||
    r.headers.has("x-github-api-version-selected");
  const quotaEmpty = r.headers.get("x-ratelimit-remaining") === "0";
  const retryHeader = r.headers.has("retry-after");
  let denial: Denial = quotaEmpty ? "primary" : "unknown";
  const remaining = r.headers.get("x-ratelimit-remaining");
  const quotaState = quotaEmpty
    ? "empty"
    : remaining === null
    ? "absent"
    : /^[1-9]\d*$/.test(remaining)
    ? "positive"
    : "invalid";
  let detail: Detail = quotaEmpty ? "quota" : "none";
  let shape: Shape = "not_read";
  if (!quotaEmpty && githubMarker) {
    if (r.headers.has("x-github-sso")) {
      denial = "policy";
      detail = "sso";
    } else if (!r.body) shape = "empty";
    else {
      try {
        const raw = (await text(r, 8192)).trim();
        shape = !raw ? "empty" : raw.startsWith("<") ? "html" : "text";
        let message = raw;
        if (raw.startsWith("{")) {
          const body = JSON.parse(raw);
          message = typeof body?.message === "string" ? body.message : "";
          shape = message ? "json_message" : "json";
        }
        [denial, detail] = classify(message);
      } catch {
        shape = "unreadable";
      }
    }
  }
  if (!r.bodyUsed) await r.body?.cancel().catch(() => {});
  return new LatestDenied(
    retryAfterMs,
    denial,
    githubMarker,
    quotaEmpty,
    retryHeader,
    detail,
    shape,
    quotaState,
    r.headers.has("x-github-api-version-selected"),
  );
}

export async function collectLatest(
  previous: OriginState | undefined,
  token?: string,
  observe?: (stage: string, status?: number) => void,
) {
  const state: OriginState = { pages: [], notes: {}, authenticated: !!token };
  let releases: GithubReleaseItem[] = [];
  let requests = 0, notModified = 0;
  let deadline = Infinity;
  async function get(url: string, etag?: string) {
    const kind = url === api ? "repo" : url.startsWith(api) ? "page" : "notes";
    observe?.(`${kind}_fetch`);
    const headers = new Headers({
      "User-Agent": "XMCL-Latest",
      "Cache-Control": "no-cache",
    });
    if (kind !== "notes") {
      headers.set("Accept", "application/vnd.github+json");
      headers.set("X-GitHub-Api-Version", "2022-11-28");
      if (token) headers.set("Authorization", `Bearer ${token}`);
    }
    if (etag) headers.set("If-None-Match", etag);
    requests++;
    const r = await fetch(url, {
      headers,
      // workerd supports manual/follow only. Never follow redirects with credentials.
      redirect: "manual",
      signal: AbortSignal.timeout(
        Math.max(1, Math.min(8000, deadline - Date.now())),
      ),
    });
    observe?.(`${kind}_http`, r.status);
    if (r.status >= 300 && r.status < 400 && r.status !== 304) {
      await r.body?.cancel();
      throw new Error("Latest redirect refused");
    }
    if (r.status === 429 || r.status === 403 || r.headers.has("retry-after")) {
      const retry = r.headers.get("retry-after") ?? "";
      const reset = r.headers.get("x-ratelimit-remaining") === "0"
        ? Number(r.headers.get("x-ratelimit-reset")) * 1000 - Date.now()
        : 0;
      const ms = Number(retry) * 1000 || Date.parse(retry) - Date.now();
      const delay = Math.max(
        Number.isFinite(ms) && ms > 0 ? ms : 60000,
        Number.isFinite(reset) ? reset : 0,
      );
      throw await denied(r, delay);
    }
    return r;
  }
  async function publicRepo() {
    const r = await get(api);
    check(r.status === 200);
    observe?.("repo_decode", r.status);
    const data = JSON.parse(await text(r, 256 * 1024));
    observe?.("repo_validate", r.status);
    check(
      data.full_name?.toLowerCase() === repo && data.private === false &&
        data.visibility === "public",
    );
    return data.id;
  }
  const id = token ? await publicRepo() : undefined;
  let complete = false;
  const seen = new Set<string>();
  // A full terminal page can gain a successor without changing its ETag.
  async function readPage(i: number, old?: Page): Promise<Page> {
    const r = await get(
      `${api}/releases?per_page=30&page=${i + 1}`,
      old?.etag,
    );
    const link = r.headers.get("link");
    const next = link !== null && /rel="?next\b/i.test(link);
    if (r.status === 304) {
      notModified++;
      check(old?.etag);
      return {
        ...old,
        items: parse(old.items),
        more: old.full || (link === null ? old.more : next),
      };
    } else {
      check(r.status === 200);
      observe?.("page_decode", r.status);
      const rows = JSON.parse(await text(r, max));
      observe?.("page_validate", r.status);
      const items = parse(rows);
      const full = rows.length === 30;
      const more = full || next;
      check(!more || rows.length === 30);
      return { full, etag: r.headers.get("etag") ?? undefined, items, more };
    }
  }
  // Reserve calls for head verification and translations. A partial window is never publishable.
  let pageBytes = 0;
  for (let i = 0; i < 30; i++) {
    const old = previous?.authenticated === !!token
      ? previous.pages[i]
      : undefined;
    const page = await readPage(i, old?.full === undefined ? undefined : old);
    pageBytes += new TextEncoder().encode(JSON.stringify(page.items)).length;
    check(pageBytes <= max);
    for (const item of page.items) {
      check(!seen.has(item.tag_name));
      seen.add(item.tag_name);
      releases.push(item);
    }
    state.pages.push(page);
    if (!page.more) {
      complete = true;
      break;
    }
  }
  check(complete);
  // Recheck the head before publishing a multi-page view. Ignore volatile counters.
  if (state.pages.length > 1) {
    const first = state.pages[0];
    const verified = await readPage(0, first);
    observe?.("page_consistency");
    const identity = (page: Page) => JSON.stringify(page.items);
    check(
      verified.more === first.more && identity(first) === identity(verified),
    );
    state.pages[0] = verified;
    releases.splice(0, first.items.length, ...verified.items);
  }
  if (token) check(await publicRepo() === id);
  releases = compact(releases);
  const size = (x: unknown) =>
    new TextEncoder().encode(JSON.stringify(x)).length;
  let room = max - size(releases) - 4096;
  check(room > 0);
  // Bound optional translations independently; missing entries fall back to body.
  let attempts = 0;
  const tail = Math.max(0, releases.length - 5);
  const cursor = previous?.cursor ?? 0;
  const now = Date.now();
  const last = previous?.checkedNotesAt ?? 0;
  const scan =
    notModified !== state.pages.length + Number(state.pages.length > 1) ||
    !last || now < last || now - last >= 300000;
  state.checkedNotesAt = scan ? now : last;
  state.fetchedAt = {};
  state.cursor = !scan ? cursor : tail ? (cursor + 10) % tail : 0;
  deadline = Date.now() + 15000;
  for (const [index, { tag_name }] of releases.entries()) {
    for (const lang of ["zh", "en"]) {
      const key = `${lang}:${tag_name}`;
      let note = previous?.notes[key];
      let fetched = previous?.fetchedAt?.[key] ?? now;
      const refresh = scan && (index < 5 ||
        (index - 5 + tail - cursor % tail) % tail < 10);
      if (refresh && attempts < 30 && requests < 45 && Date.now() < deadline) {
        attempts++;
        try {
          const r = await get(
            `https://raw.githubusercontent.com/voxelum/xmcl-page/master/src/${lang}/changelogs/${
              tag_name.replace(/^v/, "")
            }.md`,
          );
          if (r.status === 200) {
            const md = await text(r, 65536);
            fetched = Date.now();
            note = md.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
          } else if (r.status === 404) note = undefined;
        } catch (e) {
          if (e && typeof e === "object" && "retryAfterMs" in e) attempts = 30;
        }
      }
      if (note && fetched <= Date.now() && Date.now() - fetched < 86400000) {
        const cost = size({ [key]: note });
        if (cost <= room) {
          state.notes[key] = note;
          state.fetchedAt[key] = fetched;
          room -= cost;
        }
      }
    }
  }
  return {
    state,
    releases,
    notes: state.notes,
    complete,
    requests,
    notModified,
  };
}
