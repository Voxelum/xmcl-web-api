/**
 * Dedicated Rental v1 Modpack & Loader Resolver.
 *
 * Resolves user-selected server runtimes (Vanilla / Fabric / Forge / NeoForge)
 * and official remote mod identifiers (Modrinth / CurseForge) strictly server-side
 * against allowlisted upstream hosts so the client never supplies arbitrary URLs.
 *
 * Lean Server Bundle workflow:
 * 1. Client exports `.xmcl-server-bundle` (ZIP) containing only configs, scripts,
 *    and fallback local mods that cannot be downloaded from official CDNs, plus
 *    a list of trusted `(provider, projectId, fileId, path)` references.
 * 2. Control plane resolves each official mod ID via Modrinth / CurseForge APIs
 *    into verified download URLs + hashes (`sha256` / `sha512` / `sha1`).
 * 3. On every VM boot (`/enroll`), the Go Agent downloads the lean bundle from
 *    Azure Blob SAS and downloads all remote mods concurrently directly from
 *    official CDNs, verifying hashes before launching Minecraft.
 */
import { AccountError } from "./account.ts";

export type DedicatedV1LoaderKind =
  | "vanilla"
  | "fabric"
  | "forge"
  | "neoforge"
  | "paper"
  | "quilt";

export interface DedicatedV1RemoteModInput {
  provider: "modrinth" | "curseforge";
  projectId: string;
  fileId: string;
  /** Target relative path inside game dir, e.g. `mods/fabric-api.jar`. */
  path: string;
  /** Optional filename hint when a Modrinth version has multiple files. */
  filename?: string;
  /** Optional expected SHA-256 (hex) asserted by the client preflight. */
  sha256?: string;
}

export interface DedicatedV1ResolvedMod {
  provider: "modrinth" | "curseforge";
  projectId: string;
  fileId: string;
  path: string;
  url: string;
  sha256?: string;
  sha512?: string;
  sha1?: string;
  sizeBytes?: number;
}

export interface DedicatedV1LoaderConfig {
  kind: DedicatedV1LoaderKind;
  version?: string;
  jarUrl: string;
  jarSha256?: string;
  jarSha1?: string;
}

export type DedicatedV1Difficulty = "peaceful" | "easy" | "normal" | "hard";
export type DedicatedV1Gamemode =
  | "survival"
  | "creative"
  | "adventure"
  | "spectator";

export interface DedicatedV1ServerSettings {
  onlineMode?: boolean;
  motd?: string;
  maxPlayers?: number;
  viewDistance?: number;
  difficulty?: DedicatedV1Difficulty;
  gamemode?: DedicatedV1Gamemode;
  pvp?: boolean;
  whitelistEnabled?: boolean;
}

export interface DedicatedV1ModpackConfig extends DedicatedV1ServerSettings {
  minecraftVersion: string;
  loader: DedicatedV1LoaderConfig;
  bundleBlobKey?: string;
  bundleBlobRegion?: string;
  bundleSha256?: string;
  bundleSizeBytes?: number;
  remoteMods: DedicatedV1ResolvedMod[];
  updatedAt: string;
}

export interface ResolveModpackDeps {
  fetchImpl?: typeof fetch;
  curseforgeApiKey?: string;
}

const MC_VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,2}(?:[-_a-zA-Z0-9.+]+)?$/;
const LOADER_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const FABRIC_INSTALLER_VERSION = "1.0.3";

function defaultFetch(): typeof fetch {
  return (input, init) => globalThis.fetch(input, init);
}

export function sanitizeModpackRelativePath(raw: string): string {
  const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized.split("/").some((p) => !p || p === "." || p === "..") ||
    !normalized.startsWith("mods/") ||
    !normalized.toLowerCase().endsWith(".jar")
  ) {
    throw new AccountError(422, "invalid_mod_path");
  }
  return normalized;
}

function assertAllowedHost(urlStr: string, allowedHosts: readonly string[]): string {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    throw new AccountError(502, "unsafe_upstream_download_url");
  }
  if (
    u.protocol !== "https:" ||
    !allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))
  ) {
    throw new AccountError(502, "unsafe_upstream_download_url");
  }
  return u.toString();
}

export async function resolveDedicatedLoader(
  input: {
    minecraftVersion: string;
    loaderKind: DedicatedV1LoaderKind;
    loaderVersion?: string;
  },
  deps: ResolveModpackDeps = {},
): Promise<DedicatedV1LoaderConfig> {
  const mc = input.minecraftVersion.trim();
  if (!MC_VERSION_RE.test(mc)) {
    throw new AccountError(422, "invalid_minecraft_version");
  }
  const fetchFn = deps.fetchImpl ?? defaultFetch();

  if (input.loaderKind === "vanilla") {
    const manifestRes = await fetchFn(
      "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json",
      { headers: { accept: "application/json" } },
    );
    if (!manifestRes.ok) {
      throw new AccountError(502, "mojang_manifest_unavailable");
    }
    const manifest = await manifestRes.json() as {
      versions?: Array<{ id: string; url: string }>;
    };
    const entry = manifest.versions?.find((v) => v.id === mc);
    if (!entry?.url) {
      throw new AccountError(422, "minecraft_version_not_found");
    }
    const detailUrl = assertAllowedHost(entry.url, ["piston-meta.mojang.com", "launchermeta.mojang.com"]);
    const detailRes = await fetchFn(detailUrl, { headers: { accept: "application/json" } });
    if (!detailRes.ok) {
      throw new AccountError(502, "mojang_version_detail_unavailable");
    }
    const detail = await detailRes.json() as {
      downloads?: { server?: { url?: string; sha1?: string } };
    };
    const serverDl = detail.downloads?.server;
    if (!serverDl?.url || !serverDl.sha1) {
      throw new AccountError(422, "minecraft_server_download_unavailable");
    }
    return {
      kind: "vanilla",
      jarUrl: assertAllowedHost(serverDl.url, ["piston-data.mojang.com", "launcher.mojang.com"]),
      jarSha1: serverDl.sha1.toLowerCase(),
    };
  }

  if (input.loaderKind === "paper") {
    const buildsRes = await fetchFn(
      `https://api.papermc.io/v2/projects/paper/versions/${encodeURIComponent(mc)}/builds`,
      { headers: { accept: "application/json" } },
    );
    if (buildsRes.status === 404) {
      throw new AccountError(422, "paper_version_not_found");
    }
    if (!buildsRes.ok) {
      throw new AccountError(502, "papermc_api_unavailable");
    }
    const payload = await buildsRes.json() as {
      builds?: Array<{
        build?: number;
        downloads?: {
          application?: { name?: string; sha256?: string };
        };
      }>;
    };
    const builds = payload.builds ?? [];
    if (builds.length === 0) {
      throw new AccountError(422, "paper_version_not_found");
    }
    const requestedBuild = input.loaderVersion?.trim();
    const chosen = requestedBuild
      ? builds.find((b) => String(b.build) === requestedBuild)
      : builds[builds.length - 1];
    if (!chosen?.build || !chosen.downloads?.application?.name) {
      throw new AccountError(422, "paper_build_not_found");
    }
    const fileName = chosen.downloads.application.name;
    const jarUrl = assertAllowedHost(
      `https://api.papermc.io/v2/projects/paper/versions/${encodeURIComponent(mc)}/builds/${chosen.build}/downloads/${encodeURIComponent(fileName)}`,
      ["api.papermc.io"],
    );
    return {
      kind: "paper",
      version: String(chosen.build),
      jarUrl,
      ...(chosen.downloads.application.sha256
        ? { jarSha256: chosen.downloads.application.sha256.toLowerCase() }
        : {}),
    };
  }

  const ver = input.loaderVersion?.trim() ?? "";
  if (!LOADER_VERSION_RE.test(ver)) {
    throw new AccountError(422, "invalid_loader_version");
  }

  if (input.loaderKind === "quilt") {
    const jarUrl = assertAllowedHost(
      `https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(mc)}/${encodeURIComponent(ver)}/server/jar`,
      ["meta.quiltmc.org"],
    );
    return {
      kind: "quilt",
      version: ver,
      jarUrl,
    };
  }

  if (input.loaderKind === "fabric") {
    const jarUrl = assertAllowedHost(
      `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mc)}/${encodeURIComponent(ver)}/${FABRIC_INSTALLER_VERSION}/server/jar`,
      ["meta.fabricmc.net"],
    );
    return {
      kind: "fabric",
      version: ver,
      jarUrl,
    };
  }

  if (input.loaderKind === "neoforge") {
    const jarUrl = assertAllowedHost(
      `https://maven.neoforged.net/releases/net/neoforged/neoforge/${encodeURIComponent(ver)}/neoforge-${encodeURIComponent(ver)}-installer.jar`,
      ["maven.neoforged.net"],
    );
    return {
      kind: "neoforge",
      version: ver,
      jarUrl,
    };
  }

  if (input.loaderKind === "forge") {
    const fullVer = ver.startsWith(`${mc}-`) ? ver : `${mc}-${ver}`;
    const jarUrl = assertAllowedHost(
      `https://maven.minecraftforge.net/net/minecraftforge/forge/${encodeURIComponent(fullVer)}/forge-${encodeURIComponent(fullVer)}-installer.jar`,
      ["maven.minecraftforge.net"],
    );
    return {
      kind: "forge",
      version: fullVer,
      jarUrl,
    };
  }

  throw new AccountError(422, "unsupported_loader_kind");
}

export async function resolveRemoteMod(
  mod: DedicatedV1RemoteModInput,
  deps: ResolveModpackDeps = {},
): Promise<DedicatedV1ResolvedMod> {
  const safePath = sanitizeModpackRelativePath(mod.path);
  const fetchFn = deps.fetchImpl ?? defaultFetch();

  if (mod.provider === "modrinth") {
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(mod.projectId) ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(mod.fileId)
    ) {
      throw new AccountError(422, "invalid_modrinth_reference");
    }
    const res = await fetchFn(
      `https://api.modrinth.com/v2/version/${encodeURIComponent(mod.fileId)}`,
      {
        headers: {
          accept: "application/json",
          "user-agent": "XMCL-ControlPlane/1.0",
        },
      },
    );
    if (res.status === 404) {
      throw new AccountError(422, "modrinth_version_not_found");
    }
    if (!res.ok) {
      throw new AccountError(502, "modrinth_api_unavailable");
    }
    const version = await res.json() as {
      project_id?: string;
      id?: string;
      files?: Array<{
        filename?: string;
        url?: string;
        size?: number;
        primary?: boolean;
        hashes?: { sha512?: string; sha1?: string; sha256?: string };
      }>;
    };
    if (version.project_id !== mod.projectId || version.id !== mod.fileId) {
      throw new AccountError(422, "modrinth_source_mismatch");
    }
    const file =
      (mod.filename
        ? version.files?.find((f) => f.filename === mod.filename)
        : undefined) ??
      version.files?.find((f) => f.primary) ??
      version.files?.[0];
    if (!file?.url) {
      throw new AccountError(422, "modrinth_file_missing");
    }
    const url = assertAllowedHost(file.url, ["cdn.modrinth.com"]);
    const sha512 = file.hashes?.sha512?.toLowerCase();
    const sha1 = file.hashes?.sha1?.toLowerCase();
    const sha256 = file.hashes?.sha256?.toLowerCase() ?? mod.sha256?.toLowerCase();
    if (!sha512 && !sha256 && !sha1) {
      throw new AccountError(502, "modrinth_hash_missing");
    }
    return {
      provider: "modrinth",
      projectId: mod.projectId,
      fileId: mod.fileId,
      path: safePath,
      url,
      ...(sha256 ? { sha256 } : {}),
      ...(sha512 ? { sha512 } : {}),
      ...(sha1 ? { sha1 } : {}),
      ...(Number.isSafeInteger(file.size) && (file.size ?? 0) > 0
        ? { sizeBytes: file.size }
        : {}),
    };
  }

  if (mod.provider === "curseforge") {
    if (!/^\d+$/.test(mod.projectId) || !/^\d+$/.test(mod.fileId)) {
      throw new AccountError(422, "invalid_curseforge_reference");
    }
    if (!deps.curseforgeApiKey) {
      throw new AccountError(503, "curseforge_api_not_configured");
    }
    const res = await fetchFn(
      `https://api.curseforge.com/v1/mods/${mod.projectId}/files/${mod.fileId}`,
      {
        headers: {
          accept: "application/json",
          "x-api-key": deps.curseforgeApiKey,
        },
      },
    );
    if (res.status === 404) {
      throw new AccountError(422, "curseforge_file_not_found");
    }
    if (!res.ok) {
      throw new AccountError(502, "curseforge_api_unavailable");
    }
    const payload = await res.json() as {
      data?: {
        id?: number;
        modId?: number;
        fileName?: string;
        downloadUrl?: string | null;
        fileLength?: number;
        hashes?: Array<{ algo?: number; value?: string }>;
      };
    };
    const file = payload.data;
    if (
      String(file?.modId) !== mod.projectId ||
      String(file?.id) !== mod.fileId
    ) {
      throw new AccountError(422, "curseforge_source_mismatch");
    }
    if (!file?.downloadUrl) {
      // CurseForge author disabled third-party distribution; client must pack it in the lean bundle.
      throw new AccountError(422, "curseforge_distribution_disabled");
    }
    const url = assertAllowedHost(file.downloadUrl, ["edge.forgecdn.net", "mediafilez.forgecdn.net", "forgecdn.net"]);
    const sha1 = file.hashes?.find((h) => h.algo === 1)?.value?.toLowerCase();
    const sha256 = file.hashes?.find((h) => h.algo === 3)?.value?.toLowerCase() ?? mod.sha256?.toLowerCase();
    if (!sha1 && !sha256) {
      throw new AccountError(502, "curseforge_hash_missing");
    }
    return {
      provider: "curseforge",
      projectId: mod.projectId,
      fileId: mod.fileId,
      path: safePath,
      url,
      ...(sha256 ? { sha256 } : {}),
      ...(sha1 ? { sha1 } : {}),
      ...(Number.isSafeInteger(file.fileLength) && (file.fileLength ?? 0) > 0
        ? { sizeBytes: file.fileLength }
        : {}),
    };
  }

  throw new AccountError(422, "unsupported_mod_provider");
}

export async function resolveRemoteModList(
  mods: readonly DedicatedV1RemoteModInput[],
  deps: ResolveModpackDeps = {},
): Promise<DedicatedV1ResolvedMod[]> {
  if (mods.length > 500) {
    throw new AccountError(422, "too_many_remote_mods");
  }
  const seenPaths = new Set<string>();
  const resolved: DedicatedV1ResolvedMod[] = [];
  // Resolve in small bounded batches to stay gentle on Cloudflare Workers subrequest limits
  const batchSize = 8;
  for (let i = 0; i < mods.length; i += batchSize) {
    const batch = mods.slice(i, i + batchSize);
    const items = await Promise.all(
      batch.map((m) => resolveRemoteMod(m, deps)),
    );
    for (const item of items) {
      if (seenPaths.has(item.path)) {
        throw new AccountError(422, "duplicate_mod_path");
      }
      seenPaths.add(item.path);
      resolved.push(item);
    }
  }
  return resolved;
}
