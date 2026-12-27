import type { GithubReleaseItem } from "./latest.ts";
import type { DurableObjectNamespace } from "./cloudflare/types.ts";

export interface LatestSnapshot {
  verifiedAt: number;
  releases: GithubReleaseItem[];
  notes: Record<string, string>;
  complete: boolean;
}
export interface LatestEnv {
  XMCL_DEPLOYMENT_ENVIRONMENT?: string;
  LATEST_MODE?: string;
  LATEST_KV?: {
    get(key: string): Promise<string | null>;
    put(
      key: string,
      value: string,
      options: { expiration: number },
    ): Promise<void>;
  };
  LATEST_SYNC?: DurableObjectNamespace;
  LATEST_WEBHOOK_SECRET?: string;
  LATEST_GITHUB_TOKEN?: string;
}
export const hardAge = 86400000;
export async function digestLatest(value: string | Uint8Array<ArrayBuffer>) {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(hash),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
async function loadGeneration(env: LatestEnv, key: string) {
  const kv = env.LATEST_KV!;
  const head = JSON.parse(await kv.get(key) || "null");
  if (
    head?.key !== key || !Number.isSafeInteger(head.verifiedAt) ||
    head.verifiedAt > Date.now() || Date.now() - head.verifiedAt >= hardAge ||
    typeof head.digest !== "string" || !/^[a-f0-9]{64}$/.test(head.digest)
  ) throw new Error("Missing or expired latest pointer");
  accept(env, key, head.verifiedAt);
  const content = await kv.get(`${key}:${head.digest}`);
  if (!content || await digestLatest(content) !== head.digest) {
    throw new Error("Missing latest content");
  }
  return JSON.stringify({
    ...JSON.parse(content),
    key,
    verifiedAt: head.verifiedAt,
  });
}
export function latestKey(env: LatestEnv) {
  const stage = env.XMCL_DEPLOYMENT_ENVIRONMENT;
  if (stage !== "production" && stage !== "staging") {
    throw new Error("Invalid latest environment");
  }
  return `latest:v2:${stage}`;
}
// Never move a warm isolate back to an older KV replica after observing a withdrawal.
// This is not a global consistency guarantee. KV propagation is asynchronous.
const observed = new WeakMap<object, Map<string, number>>();
function accept(env: LatestEnv, key: string, epoch: number) {
  const binding = env.LATEST_KV!;
  const versions = observed.get(binding) ?? new Map<string, number>();
  if ((versions.get(key) ?? 0) > epoch) {
    throw new Error("Older latest generation");
  }
  versions.set(key, epoch);
  observed.set(binding, versions);
}
function parse(raw: string | null, key: string): LatestSnapshot {
  const s = JSON.parse(raw || "null");
  const age = Date.now() - s?.verifiedAt;
  if (
    s?.key !== key || !Number.isSafeInteger(s.verifiedAt) || age < 0 ||
    age >= hardAge || typeof s.complete !== "boolean" ||
    !Array.isArray(s.releases) || !s.notes || typeof s.notes !== "object" ||
    Array.isArray(s.notes) ||
    !Object.values(s.notes).every((n) => typeof n === "string") ||
    !s.releases.every((r: GithubReleaseItem) =>
      r?.draft === false && typeof r.tag_name === "string" &&
      typeof r.prerelease === "boolean" && typeof r.body === "string" &&
      Array.isArray(r.assets) && r.assets.every((a) =>
        typeof a?.name === "string" &&
        typeof a.browser_download_url === "string" &&
        /^https:\/\/github\.com\/voxelum\/x-minecraft-launcher\/releases\/download\//i
          .test(a.browser_download_url)
      )
    )
  ) throw new Error("Invalid latest snapshot");
  return s;
}
export async function readLatest(
  input: unknown,
): Promise<LatestSnapshot | undefined> {
  const env = input as LatestEnv | undefined;
  if (env?.LATEST_MODE !== "serve") return undefined;
  let source = "unavailable";
  let ageSeconds: number | undefined;
  try {
    const key = latestKey(env);
    const url = `https://${
      env.XMCL_DEPLOYMENT_ENVIRONMENT === "production" ? "api" : "api-staging"
    }.xmcl.app/internal/${key}/${Math.floor(Date.now() / 30000)}`;
    let edge: Cache | undefined;
    try {
      edge = await caches.open("latest-public-v2");
      const response = await edge.match(url);
      if (response) {
        const s = parse(await response.text(), key);
        accept(env, key, s.verifiedAt);
        source = "edge";
        ageSeconds = Math.floor((Date.now() - s.verifiedAt) / 1000);
        return s;
      }
    } catch { /* Cache API is optional; corrupt entries are misses. */ }
    const raw = await loadGeneration(env, key);
    const s = parse(raw, key);
    accept(env, key, s.verifiedAt);
    if (edge) {
      try {
        await edge.put(
          url,
          new Response(raw, {
            headers: {
              "Cache-Control": "public, max-age=30",
              "Content-Type": "application/json",
            },
          }),
        );
      } catch { /* KV remains authoritative. */ }
    }
    if (Date.now() - s.verifiedAt >= hardAge) throw new Error("Expired latest");
    accept(env, key, s.verifiedAt);
    source = "kv";
    ageSeconds = Math.floor((Date.now() - s.verifiedAt) / 1000);
    return s;
  } finally {
    console.log({ event: "latest.read", source, ageSeconds });
  }
}
