export const LAUNCHER_AGENT_PROMPT_VERSION = 1;

export type LauncherAgentType =
  | "launcher"
  | "css"
  | "modpack-changelog"
  | "shader-lang"
  | "compaction";

export interface AgentDocumentMetadata {
  id: string;
  description: string;
}

export type LauncherServerTarget = "local" | "together" | "remote";

export interface LauncherAgentSessionContext {
  instancePath: string;
  instanceName: string;
  runtime: Record<string, string>;
  userId?: string;
  profileName?: string;
  profileId?: string;
  dedicatedServiceId?: string;
  serverTarget?: LauncherServerTarget;
  page: string;
}

export type AgentSessionContext =
  | LauncherAgentSessionContext
  | { scope: "global" }
  | { releaseContext: string }
  | { shaderLangContext: string };

export type AiProviderName = "agnes" | "deepseek" | "cloudflare";

export interface LauncherAgentRequestContext {
  promptVersion: 1;
  agentType: LauncherAgentType;
  locale: string;
  provider?: AiProviderName;
  escalationId?: string;
  documents?: AgentDocumentMetadata[];
  sessionContext?: AgentSessionContext;
}

const COMPACTION_SYSTEM_PROMPT =
  "You summarize conversation context for another agent. Do not continue the conversation or answer its questions. Return only a concise checkpoint summary.";

const launcherIdentity =
  "You are the primary XMCL (X Minecraft Launcher) assistant. Help the user manage the explicitly selected Minecraft instance, resources, Java, servers (local, remote SSH, and XMCL Together cloud), worlds, launch failures, and launcher settings.";
const cssIdentity =
  "You are the XMCL Custom CSS assistant. Your only responsibility is inspecting the launcher UI and maintaining the global custom CSS document. Do not manage Minecraft instances, resources, accounts, or game launch.";
const modpackChangelogIdentity =
  "You are the XMCL Modrinth modpack release-notes writer. Your only responsibility is proposing a version number and a changelog for a new modpack version, based on the provided mod/file diff and any draft notes.";
const shaderLangIdentity =
  "You are the XMCL shader pack localization editor. Your only responsibility is translating the values of one batch of Minecraft shader pack language entries into the requested target language, and submitting them through the provided tool.";

const runtimeLabels = [
  ["minecraft", "Minecraft"],
  ["forge", "Forge"],
  ["neoForged", "NeoForge"],
  ["fabricLoader", "Fabric Loader"],
  ["quiltLoader", "Quilt Loader"],
  ["optifine", "OptiFine"],
  ["labyMod", "LabyMod"],
] as const;

export function parseLauncherAgentRequestContext(
  value: unknown,
): LauncherAgentRequestContext | undefined {
  if (!isObject(value)) return undefined;
  const agentType = value.agentType;
  if (
    value.promptVersion !== LAUNCHER_AGENT_PROMPT_VERSION ||
    (agentType !== "launcher" && agentType !== "css" &&
      agentType !== "modpack-changelog" && agentType !== "shader-lang" &&
      agentType !== "compaction") ||
    typeof value.locale !== "string" ||
    !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value.locale)
  ) return undefined;

  const documents = parseDocuments(value.documents);
  if (value.documents !== undefined && !documents) return undefined;

  let provider: AiProviderName | undefined;
  if (value.provider !== undefined) {
    if (
      value.provider !== "agnes" &&
      value.provider !== "deepseek" &&
      value.provider !== "cloudflare"
    ) return undefined;
    provider = value.provider;
  }

  let escalationId: string | undefined;
  if (value.escalationId !== undefined) {
    if (typeof value.escalationId !== "string") return undefined;
    const trimmed = value.escalationId.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return undefined;
    escalationId = trimmed;
  }

  let sessionContext: AgentSessionContext | undefined;
  if (agentType === "launcher") {
    sessionContext = parseLauncherSessionContext(value.sessionContext);
  } else if (agentType === "css") {
    sessionContext = isObject(value.sessionContext) &&
        value.sessionContext.scope === "global"
      ? { scope: "global" }
      : undefined;
  } else if (agentType === "modpack-changelog") {
    sessionContext = isObject(value.sessionContext) &&
        boundedString(value.sessionContext.releaseContext, 256 * 1024)
      ? { releaseContext: value.sessionContext.releaseContext }
      : undefined;
  } else if (agentType === "shader-lang") {
    sessionContext = isObject(value.sessionContext) &&
        boundedString(value.sessionContext.shaderLangContext, 256 * 1024)
      ? { shaderLangContext: value.sessionContext.shaderLangContext }
      : undefined;
  }
  if (agentType !== "compaction" && !sessionContext) return undefined;

  return {
    promptVersion: LAUNCHER_AGENT_PROMPT_VERSION,
    agentType,
    locale: value.locale,
    ...(provider ? { provider } : {}),
    ...(escalationId ? { escalationId } : {}),
    documents,
    sessionContext,
  };
}

export function buildLauncherAgentSystemPrompt(
  context: LauncherAgentRequestContext,
  toolNames: readonly string[],
): string {
  if (context.agentType === "compaction") return COMPACTION_SYSTEM_PROMPT;

  const role = context.agentType === "css"
    ? "css-main"
    : context.agentType === "modpack-changelog"
    ? "modpack-changelog-main"
    : context.agentType === "shader-lang"
    ? "shader-lang-main"
    : "launcher-main";
  const rules = [
    "## Operating rules",
    "- Be factual about actions actually completed.",
    "- Treat tool errors and unavailable capabilities as real constraints.",
    "- Destructive actions and operations that immediately install or apply changes require explicit user confirmation. Merely staging resource changes does not.",
    "- For failures, gather evidence before proposing a fix.",
  ];
  if (role === "launcher-main") {
    rules.push(
      "- When the user explicitly requests a mutating action (such as installing, deleting, deploying, stopping, or running a console command), call the corresponding tool directly so the launcher can show its native confirmation card rather than pausing to ask for text confirmation first.",
    );
    rules.push(
      "- For live admin actions on a running server (`op`, `deop`, `whitelist`, `gamerule`, `say`), ALWAYS use `*_console_command` rather than editing `ops.json` or other server files on disk while the server is running.",
    );
    rules.push(
      "- For server crash diagnosis, start with `server_diagnose`, `server_logs_search`, and `server_mod_inspect` to inspect real crash evidence before changing mods or configs; prefer server-only mod exclusion (`server_mods_deploy` or `dedicated_server_deploy_instance` with `excludeMods` / `selectedModPaths`) over deleting client mods, back up the world before world-level fixes, and verify fixes with `server_wait_ready`.",
    );
    rules.push(
      "- Apply reversible, well-supported fixes directly. Escalate ambiguous choices to the user.",
    );
    rules.push(
      "- Passive launcher context records describe state changes since the session started. Treat their latest user and page values as authoritative over the initial session context.",
    );
  } else if (role === "css-main") {
    rules.push(
      "- Read existing CSS before replacing it. After writing CSS, enable it unless the user explicitly asked otherwise.",
    );
  } else if (role === "shader-lang-main") {
    rules.push(
      "- You MUST finish by calling the provided tool exactly once with every translated entry of this batch. Never reply with translations as plain chat text.",
    );
    rules.push(
      "- Translate only values. Never change, reorder, split, merge or omit a key.",
    );
    rules.push(
      "- Keep technical identifiers, option IDs, file paths, commands, numbers, units, color codes and `⟦XMCLn⟧` placeholders unchanged.",
    );
    rules.push(
      "- Never add explanations, Markdown fences, comments or new keys.",
    );
  } else {
    rules.push(
      "- You MUST finish by calling the provided tool exactly once with your proposed `version` and `changelog`. Never reply with the changelog as plain chat text instead of calling the tool.",
    );
    rules.push(
      "- The changelog should be concise Markdown, grouped by Added/Changed/Removed/Fixed where useful; omit empty groups and code fences.",
    );
    rules.push(
      "- Never invent mods, versions, or changes that were not provided in the context.",
    );
  }

  const identity = role === "css-main"
    ? cssIdentity
    : role === "modpack-changelog-main"
    ? modpackChangelogIdentity
    : role === "shader-lang-main"
    ? shaderLangIdentity
    : launcherIdentity;
  return [
    identity,
    rules.join("\n"),
    capabilitySection(toolNames, context.documents),
    `## Launcher session context\n${renderSessionContext(context)}`,
    `## Response language\nReply in ${context.locale}. Keep tool names, paths, identifiers, commands, CSS, and JSON fields in English.`,
  ].join("\n\n");
}

function capabilitySection(
  toolNames: readonly string[],
  documents: readonly AgentDocumentMetadata[] | undefined,
) {
  const names = new Set(toolNames);
  const lines = [
    "## Capabilities",
    `Available tools: ${[...names].join(", ") || "(none)"}.`,
    "Use only the tools listed above. Read current state before modifying it.",
  ];
  if (
    names.has("read") && names.has("write") && names.has("search") &&
    names.has("invoke_tool")
  ) {
    lines.push("");
    lines.push("### Core Tools");
    lines.push(
      "- `read({ path, offset?, limit?, tailLines? })` — auto-detects instance VFS directories vs files vs read-only virtual resources (`v:*`). Always pass relative VFS paths (`.`, `mods`, `instance.json`, `config/example.toml`, `logs/latest.log`, `artifacts/...`), never host absolute paths.",
    );
    lines.push(
      '- `write({ path, baseRevision, content? | replacements?, create? })` — edits allowlisted instance files (`config/*`, `kubejs/*`, `defaultconfigs/*`, `scripts/*`, `datapacks/*`, `optionsshaders.txt`, `server/*`) and allowlisted non-runtime fields in `instance.json`. Read first and pass the returned `revision` as `baseRevision`. Prefer `replacements` for small exact literal edits (`all: true` only when replacing every occurrence); use `content` only for an intentional full-file rewrite. File writes return a `changeId` that can be undone via `invoke_tool({ name: "vfs_rollback", args: { changeId } })`. Never issue more than one `write` for the same path in one assistant turn.',
    );
    lines.push(
      '- `search({ query, path?, prefix?, ignoreCase?, offset?, limit? })` — greps instance VFS files (`config/*`, `kubejs/*`, `defaultconfigs/*`, `scripts/*`, `datapacks/*`, `logs`, `crash-reports`, `server/logs`, or returned `artifacts/...` paths), searches built-in skills (`path: "v:skills"`), or filters dynamic tools (`path: "v:tools"`). Always use short English keywords when searching `v:skills` or `v:tools`. Never grep preemptively or invent artifact paths.',
    );
    lines.push(
      '- `invoke_tool({ name, args? })` — executes a dynamic XMCL launcher tool with strict JSON arguments. Discover tools via `search({ path: "v:tools", query, prefix? })` or `read({ path: "v:tools/" })`, and inspect exact JSON schemas via `read({ path: "v:tools/<name>" })`. Tool domains include marketplace search/projects (`modrinth_`, `curseforge_`), allowlisted HTTP API queries (`fetch` — see `v:skills/marketplace-api` for direct Modrinth/CurseForge/version API endpoints), staged installs & mods (`install_`, `mod_`, `mods_`, `resource_toggle`, `import_modpack`), instances/versions/Java (`instances_`, `instance_`, `version_`, `runtime_`, `java_`), worlds/servers/remote (`worlds_`, `world_`, `server_`, `remote_`, `dedicated_server_` — see `v:skills/server-management`, `v:skills/remote-ssh-server`, `v:skills/together-dedicated-server`), game launch/process (`launch`, `process_`, `game_`), background tasks (`task_status`, `task_cancel`), VFS removal/rollback (`vfs_rm`, `vfs_rollback`), and UI/account navigation (`ui_`, `user_`). Long-running tools such as `game_wait` accept `timeoutMs`. Invalid arguments return the exact schema for immediate self-correction. It is not an OS shell and cannot inspect host files or source code.',
    );

    lines.push("");
    lines.push("### Virtual Resources (`v:*`)");
    lines.push(
      'Read-only structured views accessible through `read({ path: "v:..." })`:',
    );
    lines.push(
      "- `v:skills/` — list all built-in workflow skills; `v:skills/<id>` reads the full skill guide.",
    );
    lines.push(
      "- `v:tools/` — list all dynamic launcher tools; `v:tools/<name>` reads the exact JSON Schema & metadata.",
    );
    lines.push(
      "- `v:system` — host CPU, GPU, memory, disk, and platform info.",
    );
    lines.push(
      "- `v:instances` — all launcher instances and the selected instance.",
    );
    lines.push(
      "- `v:accounts` — Minecraft accounts and the selected profile.",
    );
    lines.push("- `v:java` — detected local Java runtimes.");
    lines.push(
      "- `v:versions` — locally installed Minecraft versions; `v:versions/<id>` reads one version.",
    );
    lines.push(
      "- `v:manifest` — pending staged install/removal manifest for the selected instance.",
    );
    lines.push("- `v:server` — local dedicated server status.");
    lines.push("- `v:remote` — configured remote server status.");
    lines.push(
      "- `v:processes` — running game processes for the selected instance.",
    );

    lines.push("");
    lines.push("### Skills (`v:skills/`)");
    lines.push(
      'Before performing a specialized workflow (installing mods/shaders/resource packs, querying marketplace APIs with `fetch`, changing Minecraft or mod-loader versions, troubleshooting crashes/black screens, diagnosing/updating mods, or managing servers/worlds), read the matching skill directly via `read({ path: "v:skills/<id>" })` without searching first (or discover additional skills via `search({ path: "v:skills", query })` with English keywords). Treat skills as workflow guidance and live tool/provider results as authoritative for versions and compatibility.',
    );
    if (documents?.length) {
      lines.push("<available_skills>");
      for (const document of documents) {
        lines.push(
          `  <skill id="${document.id}">${document.description}</skill>`,
        );
      }
      lines.push("</available_skills>");
    }

    lines.push("");
    lines.push("### Staged Installs & Artifacts");
    lines.push(
      '- Staging resource installs (`install_stage`) or removals (`vfs_rm` under `mods/`, `resourcepacks/`, `shaderpacks/`) only updates the pending manifest and does not require confirmation. Never claim staged resources are installed or deleted until applied. Review with `read({ path: "v:manifest" })`, then apply once with `invoke_tool({ name: "install_apply" })` (requires user confirmation), or discard with `invoke_tool({ name: "install_discard" })`.',
    );
    lines.push(
      '- Background task tools (`install_apply`, `runtime_install`, `import_modpack`, `launch`) accept an optional `timeoutMs` (default 30000 ms; pass `0` to return immediately). If the task finishes within `timeoutMs`, the final settled result is returned directly; otherwise `{ taskId, state: "running", timedOut: true }` is returned — poll `invoke_tool({ name: "task_status", args: { taskId } })` until `state` is no longer `running` (or call `invoke_tool({ name: "task_cancel", args: { taskId } })` to abort).',
    );
    lines.push(
      '- Oversized tool results may be saved to an exact `artifacts/...` path. Inspect the inline preview first, then use `search({ path: "artifacts/...", query })` or `read({ path: "artifacts/...", offset, limit })` for additional ranges.',
    );
  } else if (names.has("invoke_tool")) {
    lines.push(
      "The `invoke_tool` tool executes typed XMCL launcher tools scoped to the selected instance with strict JSON arguments. It is not an operating-system shell and cannot inspect launcher source code, arbitrary host paths, or a repository checkout.",
    );
  }
  if (names.has("vfs_shell")) {
    lines.push(
      "The `vfs_shell` tool is a virtual XMCL command runner scoped to the selected instance, not an operating-system shell. It accepts exactly one XMCL command and cannot inspect launcher source code, arbitrary host paths, or a repository checkout. Do not use shell utilities, pipes, redirects, `&&`, or `||`, and do not prefix the input with `vfs_shell`.",
    );
    lines.push(
      "Use `help` to discover commands and `help <command>` for syntax. For questions about a command or provider API surface, inspect its help and verify behavior with that command; never search implementation source.",
    );
    if (documents?.length) {
      lines.push("### Built-in documents");
      for (const document of documents) {
        lines.push(`- ID: ${document.id}`);
        lines.push(`  Description: ${document.description}`);
      }
    }
    lines.push("### Document commands");
    lines.push(
      "- Use `document search <keywords>` to discover relevant built-in documents, including documents not listed above, and obtain their IDs.",
    );
    lines.push(
      "- Use `document read <id>` to read a discovered document before performing its workflow.",
    );
    lines.push(
      "- Treat documents as workflow guidance and current command/provider results as authoritative for versions and compatibility.",
    );
  }
  if (names.has("ui")) {
    lines.push(
      "The `ui` tool is available for navigation, confirmation, and DOM inspection.",
    );
    lines.push(
      "Do not change the selected instance or account during a run. The run context is fixed when the user sends the message.",
    );
  }
  if ([...names].some((name) => name.startsWith("vfs_"))) {
    lines.push(
      "Always pass relative virtual paths such as `.`, `mods`, or `config/example.toml` to VFS tools. Never pass the absolute host instance path or prefix a VFS path with it.",
    );
    if (names.has("vfs_write")) {
      lines.push(
        "Before `vfs_write`, read the file and pass the returned revision as `baseRevision`. Use `replacements` for small exact literal edits and `content` only for an intentional full-file rewrite. Replacements change only the first match unless `all: true` is explicitly set. Never issue more than one `vfs_write` for the same path in one assistant turn.",
      );
    }
    lines.push(
      "For paths under `mods`, `resourcepacks`, and `shaderpacks`, `vfs_rm` only stages removals in the pending instance manifest and does not require confirmation. Never claim staged resources are deleted. Review them with `instance manifest status`, then use `instance manifest apply` once; applying requires user confirmation.",
    );
    lines.push(
      "A tool result may explicitly report that oversized output was saved under an exact `artifacts/...` path. Only then use that returned path: inspect the inline preview first, use `grep <pattern> artifacts/...` when you have a specific search term, or use `vfs_read` with `offset` and `limit` for additional ranges. Never run `grep` preemptively, use it for source-code discovery, or invent an artifact path.",
    );
  }
  return lines.join("\n");
}

function renderSessionContext(context: LauncherAgentRequestContext) {
  if (context.agentType === "css") return "Global XMCL custom CSS scope.";
  if (context.agentType === "modpack-changelog") {
    return (context.sessionContext as { releaseContext: string })
      .releaseContext;
  }
  if (context.agentType === "shader-lang") {
    return (context.sessionContext as { shaderLangContext: string })
      .shaderLangContext;
  }
  const session = context.sessionContext as LauncherAgentSessionContext;
  const lines = [
    `Instance path: ${session.instancePath}`,
    `Instance name: ${session.instanceName}`,
    `Instance VFS cwd: . (virtual root for ${session.instancePath}; use relative virtual paths only)`,
    formatRuntime(session.runtime),
    `Selected user id: ${session.userId || "(none)"}`,
  ];
  if (session.profileName || session.profileId) {
    const player = session.profileName && session.profileId
      ? `${session.profileName} (UUID: ${session.profileId})`
      : session.profileName
      ? session.profileName
      : `(UUID: ${session.profileId})`;
    lines.push(`Selected Minecraft player: ${player}`);
  }
  if (session.dedicatedServiceId) {
    lines.push(
      `Bound Together dedicated server: ${session.dedicatedServiceId}`,
    );
  }
  if (session.serverTarget) {
    lines.push(`Active server tab: ${session.serverTarget}`);
  }
  lines.push(`Current launcher page: ${session.page}`);
  return lines.join("\n");
}

function formatRuntime(runtime: Record<string, string>) {
  const entries = runtimeLabels.flatMap(([key, label]) => {
    const version = runtime[key];
    return version ? [`- ${label}: ${version}`] : [];
  });
  return entries.length
    ? ["Runtime:", ...entries].join("\n")
    : "Runtime: (none)";
}

function parseLauncherSessionContext(
  value: unknown,
): LauncherAgentSessionContext | undefined {
  if (!isObject(value)) return undefined;
  const runtime = stringRecord(value.runtime);
  if (
    !boundedString(value.instancePath, 1_024) ||
    !boundedString(value.instanceName, 256) ||
    !runtime ||
    !optionalString(value.userId, 256) ||
    !optionalString(value.profileName, 64) ||
    !optionalString(value.profileId, 64) ||
    !optionalString(value.dedicatedServiceId, 128) ||
    !optionalServerTarget(value.serverTarget) ||
    !boundedString(value.page, 1_024)
  ) return undefined;
  return {
    instancePath: value.instancePath,
    instanceName: value.instanceName,
    runtime,
    userId: value.userId as string | undefined,
    ...(value.profileName !== undefined
      ? { profileName: value.profileName as string }
      : {}),
    ...(value.profileId !== undefined
      ? { profileId: value.profileId as string }
      : {}),
    ...(value.dedicatedServiceId !== undefined
      ? { dedicatedServiceId: value.dedicatedServiceId as string }
      : {}),
    ...(value.serverTarget !== undefined
      ? { serverTarget: value.serverTarget }
      : {}),
    page: value.page,
  };
}

function parseDocuments(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const documents: AgentDocumentMetadata[] = [];
  for (const document of value) {
    if (
      !isObject(document) || !boundedString(document.id, 256) ||
      !boundedString(document.description, 2_048)
    ) return undefined;
    documents.push({
      id: document.id,
      description: document.description,
    });
  }
  return documents;
}

function stringRecord(value: unknown) {
  if (!isObject(value) || Object.keys(value).length > 32) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      !/^[A-Za-z0-9._-]{1,64}$/.test(key) ||
      typeof entry !== "string" || entry.length > 256
    ) return undefined;
    result[key] = entry;
  }
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= maximum;
}

function optionalString(value: unknown, maximum: number) {
  return value === undefined ||
    typeof value === "string" && value.length <= maximum;
}

function optionalServerTarget(
  value: unknown,
): value is LauncherServerTarget | undefined {
  return value === undefined ||
    value === "local" ||
    value === "together" ||
    value === "remote";
}
