import assert from "node:assert/strict";
import {
  buildLauncherAgentSystemPrompt,
  parseLauncherAgentRequestContext,
} from "./launcherAgentPrompt.ts";

function launcherContext() {
  return {
    promptVersion: 1,
    agentType: "launcher",
    locale: "zh-CN",
    documents: [{
      id: "instance-management",
      description: "Manage an XMCL instance.",
    }],
    sessionContext: {
      instancePath: "C:\\XMCL\\instances\\fabric",
      instanceName: "Fabric",
      runtime: { minecraft: "1.21.1", fabricLoader: "0.16.10" },
      userId: "user-1",
      page: "/mods",
    },
  };
}

Deno.test("launcher prompt validates and reconstructs current capabilities", () => {
  const context = parseLauncherAgentRequestContext(launcherContext());
  assert.ok(context);
  const prompt = buildLauncherAgentSystemPrompt(context, [
    "vfs_shell",
    "vfs_read",
    "vfs_write",
    "ui",
  ]);
  assert.match(prompt, /primary XMCL \(X Minecraft Launcher\) assistant/);
  assert.match(prompt, /Reply in zh-CN/);
  assert.match(prompt, /Instance path: C:\\XMCL\\instances\\fabric/);
  assert.match(prompt, /Instance name: Fabric/);
  assert.match(prompt, /Minecraft: 1\.21\.1/);
  assert.match(prompt, /Fabric Loader: 0\.16\.10/);
  assert.match(prompt, /Available tools: vfs_shell, vfs_read, vfs_write, ui/);
  assert.match(prompt, /Built-in documents/);
  assert.match(prompt, /Do not change the selected instance or account/);
  assert.match(prompt, /Before `vfs_write`/);
  assert.match(prompt, /native confirmation card/);
  assert.match(prompt, /\*_console_command/);
  assert.match(prompt, /server_diagnose/);
  assert.match(prompt, /server_wait_ready/);
});

Deno.test("CSS and modpack prompts use isolated server-owned roles", () => {
  const css = parseLauncherAgentRequestContext({
    promptVersion: 1,
    agentType: "css",
    locale: "en",
    sessionContext: { scope: "global" },
  });
  assert.ok(css);
  assert.match(
    buildLauncherAgentSystemPrompt(css, ["ui"]),
    /only responsibility is inspecting the launcher UI/,
  );

  const modpack = parseLauncherAgentRequestContext({
    promptVersion: 1,
    agentType: "modpack-changelog",
    locale: "en",
    sessionContext: { releaseContext: "Added Sodium 1.2.3." },
  });
  assert.ok(modpack);
  const prompt = buildLauncherAgentSystemPrompt(modpack, [
    "propose_modpack_release",
  ]);
  assert.match(prompt, /release-notes writer/);
  assert.match(prompt, /Added Sodium 1\.2\.3/);
  assert.match(prompt, /MUST finish by calling the provided tool exactly once/);
});

Deno.test("compaction uses its dedicated prompt and no session context", () => {
  const context = parseLauncherAgentRequestContext({
    promptVersion: 1,
    agentType: "compaction",
    locale: "en",
  });
  assert.ok(context);
  assert.equal(
    buildLauncherAgentSystemPrompt(context, []),
    "You summarize conversation context for another agent. Do not continue the conversation or answer its questions. Return only a concise checkpoint summary.",
  );
});

Deno.test("launcher prompt rejects unsupported versions and malformed context", () => {
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      promptVersion: 2,
    }),
    undefined,
  );
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      locale: "not a locale!",
    }),
    undefined,
  );
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      sessionContext: {
        ...launcherContext().sessionContext,
        runtime: { minecraft: 121 },
      },
    }),
    undefined,
  );
});

Deno.test("launcher prompt renders new 4-tool capabilities, v:* resources, skills, and shader-lang role", () => {
  const context = parseLauncherAgentRequestContext({
    promptVersion: 1,
    agentType: "launcher",
    locale: "zh-CN",
    documents: [
      { id: "shaderpack-enable", description: "Install and enable shader packs" },
    ],
    sessionContext: {
      instancePath: "/instances/main",
      instanceName: "Main",
      runtime: { minecraft: "1.21.4", fabricLoader: "0.16.10" },
      page: "home",
    },
  });
  assert(context);
  const prompt = buildLauncherAgentSystemPrompt(context, [
    "read",
    "write",
    "search",
    "invoke_tool",
  ]);
  assert(prompt.includes("### Core Tools"));
  assert(prompt.includes("### Virtual Resources (`v:*`)"));
  assert(prompt.includes("<available_skills>"));
  assert(
    prompt.includes(
      '<skill id="shaderpack-enable">Install and enable shader packs</skill>',
    ),
  );
  assert(prompt.includes("### Staged Installs & Artifacts"));
  assert(prompt.includes("`crash-reports`"));
  assert(prompt.includes("background tasks (`task_status`, `task_cancel`)"));
  assert(prompt.includes("Background task tools (`install_apply`, `runtime_install`, `import_modpack`, `launch`) accept an optional `timeoutMs`"));
  assert(prompt.includes("vfs_rollback"));
  assert(prompt.includes("v:skills/marketplace-api"));
  assert(
    prompt.includes("servers (local, remote SSH, and XMCL Together cloud)"),
  );
  assert(prompt.includes("dedicated_server_"));
  assert(prompt.includes("v:skills/server-management"));
  assert(prompt.includes("v:skills/remote-ssh-server"));
  assert(prompt.includes("v:skills/together-dedicated-server"));

  const shaderCtx = parseLauncherAgentRequestContext({
    promptVersion: 1,
    agentType: "shader-lang",
    locale: "zh-CN",
    sessionContext: { shaderLangContext: "Shader: BSL, Target: zh_cn" },
  });
  assert(shaderCtx);
  const shaderPrompt = buildLauncherAgentSystemPrompt(shaderCtx, [
    "submit_translations",
  ]);
  assert(shaderPrompt.includes("XMCL shader pack localization editor"));
  assert(shaderPrompt.includes("Shader: BSL, Target: zh_cn"));
});

Deno.test("launcher prompt parses and renders optional player and server OP session context", () => {
  const withoutOptional = parseLauncherAgentRequestContext(launcherContext());
  assert.ok(withoutOptional);
  const basePrompt = buildLauncherAgentSystemPrompt(withoutOptional, [
    "read",
    "write",
    "search",
    "invoke_tool",
  ]);
  assert(!basePrompt.includes("Selected Minecraft player:"));
  assert(!basePrompt.includes("Bound Together dedicated server:"));
  assert(!basePrompt.includes("Active server tab:"));

  const withAll = parseLauncherAgentRequestContext({
    ...launcherContext(),
    sessionContext: {
      ...launcherContext().sessionContext,
      profileName: "Steve",
      profileId: "069a79f4-44e9-4726-a5be-fca90e38aaf5",
      dedicatedServiceId: "svc_together_123",
      serverTarget: "together",
    },
  });
  assert.ok(withAll);
  const fullPrompt = buildLauncherAgentSystemPrompt(withAll, [
    "read",
    "write",
    "search",
    "invoke_tool",
  ]);
  assert(
    fullPrompt.includes(
      "Selected Minecraft player: Steve (UUID: 069a79f4-44e9-4726-a5be-fca90e38aaf5)",
    ),
  );
  assert(
    fullPrompt.includes("Bound Together dedicated server: svc_together_123"),
  );
  assert(fullPrompt.includes("Active server tab: together"));

  const withNameOnly = parseLauncherAgentRequestContext({
    ...launcherContext(),
    sessionContext: {
      ...launcherContext().sessionContext,
      profileName: "Alex",
      serverTarget: "local",
    },
  });
  assert.ok(withNameOnly);
  const nameOnlyPrompt = buildLauncherAgentSystemPrompt(withNameOnly, [
    "read",
    "write",
    "search",
    "invoke_tool",
  ]);
  assert(nameOnlyPrompt.includes("Selected Minecraft player: Alex\n"));
  assert(nameOnlyPrompt.includes("Active server tab: local"));

  const withIdOnly = parseLauncherAgentRequestContext({
    ...launcherContext(),
    sessionContext: {
      ...launcherContext().sessionContext,
      profileId: "069a79f4-44e9-4726-a5be-fca90e38aaf5",
      serverTarget: "remote",
    },
  });
  assert.ok(withIdOnly);
  const idOnlyPrompt = buildLauncherAgentSystemPrompt(withIdOnly, [
    "read",
    "write",
    "search",
    "invoke_tool",
  ]);
  assert(
    idOnlyPrompt.includes(
      "Selected Minecraft player: (UUID: 069a79f4-44e9-4726-a5be-fca90e38aaf5)",
    ),
  );
  assert(idOnlyPrompt.includes("Active server tab: remote"));

  // Invalid serverTarget and overlong optional strings are rejected
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      sessionContext: {
        ...launcherContext().sessionContext,
        serverTarget: "cloud",
      },
    }),
    undefined,
  );
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      sessionContext: {
        ...launcherContext().sessionContext,
        profileName: "a".repeat(65),
      },
    }),
    undefined,
  );
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      sessionContext: {
        ...launcherContext().sessionContext,
        profileId: "b".repeat(65),
      },
    }),
    undefined,
  );
  assert.equal(
    parseLauncherAgentRequestContext({
      ...launcherContext(),
      sessionContext: {
        ...launcherContext().sessionContext,
        dedicatedServiceId: "c".repeat(129),
      },
    }),
    undefined,
  );
});
