import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { buildDedicatedV1BootstrapScript } from "./dedicatedV1Bootstrap.ts";

const hash = "a".repeat(64);
const script = buildDedicatedV1BootstrapScript({
  agentSha256: hash,
  agentDownloadUrl: "https://example.invalid/agent",
  agentConfigJson: "{}",
});
const agent = script.split("install_agent() {")[1].split("\n}")[0];
Deno.test("baked binaries short-circuit both network paths", () => {
  assert.match(
    agent,
    new RegExp(
      hash +
        "  /opt/xmcl-dedicated/xmcl-dedicated-agent' \\| sha256sum -c -[^\\n]*return 0; fi[\\s\\S]*curl",
    ),
  );
  assert.match(
    script,
    /has_java21\(\) \{\n +if \[ -x \/opt\/xmcl-dedicated\/jre\/bin\/java \][^\n]*release; then\n[^\n]*return 0/,
  );
  assert.match(
    script,
    /install_jre21\(\) \{\n +if has_java21; then return 0; fi\n +if curl/,
  );
});
Deno.test("replacement verifies and chmods a same-directory temporary file before rename", () => {
  assert.match(
    agent,
    /mktemp "\$agent\.XXXXXX\.tmp"[\s\S]*curl[^\n]*-o "\$tmp"[^\n]*\n[^\n]*\$tmp" \| sha256sum -c -\n +chmod 755 "\$tmp"\n +mv -f "\$tmp" "\$agent"/,
  );
});
Deno.test("bake and bootstrap agree on hardened unit; config stays private", async () => {
  assert.match(script, /chmod 600 \/etc\/xmcl-dedicated\/agent\.json/);
  const encoded = script.match(
    /echo '([^']+)' \| base64 -d > \/etc\/systemd\/system/,
  );
  assert.ok(encoded);
  const unit = Buffer.from(encoded[1], "base64").toString();
  const bake = await Deno.readTextFile(
    new URL("../apps/dedicated-agent/bake-lightnode-image.sh", import.meta.url),
  );
  assert.equal(unit, bake.split("<<'EOF'\n")[1].split("\nEOF\n")[0] + "\n");
  for (
    const setting of [
      "User=xmcl-mc",
      "NoNewPrivileges=true",
      "ProtectSystem=strict",
      "Restart=on-failure",
    ]
  ) assert.ok(unit.split("\n").includes(setting));
});
