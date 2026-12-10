/// <reference path="./ssh2Client.d.ts" />
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import Client from "ssh2/lib/client.js";

export interface DedicatedV1BootstrapScriptOptions {
  agentDownloadUrl: string;
  agentSha256: string;
  agentConfigJson: string;
}

/**
 * Generates the idempotent one-shot bootstrap shell script executed over
 * controlled TOFU SSH on a fresh LightNode Ubuntu VM.
 *
 * Security & operational properties:
 * - Runs the Go agent as unprivileged system user `xmcl-mc` (never root).
 * - Locks `/etc/xmcl-dedicated/agent.json` to `0600 xmcl-mc:xmcl-mc`.
 * - Installs & starts a hardened `xmcl-dedicated-agent.service` systemd unit
 *   (`NoNewPrivileges=true`, `ProtectSystem=strict`, `Restart=on-failure`)
 *   when systemd is present, with non-root `nohup` fallback otherwise.
 */
export function buildDedicatedV1BootstrapScript(
  opts: DedicatedV1BootstrapScriptOptions,
): string {
  const configB64 = Buffer.from(opts.agentConfigJson, "utf8").toString(
    "base64",
  );
  const serviceUnit = [
    "[Unit]",
    "Description=XMCL Dedicated Rental v1 Agent",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "User=xmcl-mc",
    "Group=xmcl-mc",
    "ExecStart=/opt/xmcl-dedicated/xmcl-dedicated-agent -config /etc/xmcl-dedicated/agent.json",
    "Restart=on-failure",
    "RestartSec=3",
    "NoNewPrivileges=true",
    "ProtectSystem=strict",
    "ReadWritePaths=/var/lib/xmcl-dedicated /var/log/xmcl-dedicated",
    "StandardOutput=append:/var/log/xmcl-dedicated/agent.log",
    "StandardError=append:/var/log/xmcl-dedicated/agent.log",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
  const serviceUnitB64 = Buffer.from(serviceUnit, "utf8").toString("base64");

  return [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    "if ! id -u xmcl-mc >/dev/null 2>&1; then useradd --system --no-create-home --shell /usr/sbin/nologin xmcl-mc; fi",
    "if ! command -v java >/dev/null 2>&1; then apt-get update -qq && apt-get install -y -qq --no-install-recommends openjdk-21-jre-headless curl ca-certificates tar gzip; fi",
    "mkdir -p /opt/xmcl-dedicated /var/lib/xmcl-dedicated /etc/xmcl-dedicated /var/log/xmcl-dedicated",
    `curl -fsSL -o /opt/xmcl-dedicated/xmcl-dedicated-agent '${opts.agentDownloadUrl}'`,
    `echo '${opts.agentSha256}  /opt/xmcl-dedicated/xmcl-dedicated-agent' | sha256sum -c -`,
    "chmod 755 /opt/xmcl-dedicated/xmcl-dedicated-agent",
    `echo '${configB64}' | base64 -d > /etc/xmcl-dedicated/agent.json`,
    "chown -R xmcl-mc:xmcl-mc /var/lib/xmcl-dedicated /var/log/xmcl-dedicated",
    "chown xmcl-mc:xmcl-mc /etc/xmcl-dedicated/agent.json",
    "chmod 600 /etc/xmcl-dedicated/agent.json",
    "if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then",
    `  echo '${serviceUnitB64}' | base64 -d > /etc/systemd/system/xmcl-dedicated-agent.service`,
    "  chmod 644 /etc/systemd/system/xmcl-dedicated-agent.service",
    "  systemctl daemon-reload",
    "  systemctl enable --now xmcl-dedicated-agent.service",
    "else",
    "  nohup su -s /bin/sh xmcl-mc -c '/opt/xmcl-dedicated/xmcl-dedicated-agent -config /etc/xmcl-dedicated/agent.json' > /var/log/xmcl-dedicated/agent.log 2>&1 </dev/null &",
    "fi",
    "echo BOOTSTRAP_OK",
  ].join("\n");
}

export interface DedicatedV1SshBootstrapOptions {
  host: string;
  port: number;
  privateKey: string;
  expectedPinnedFingerprint?: string;
  onObservedFingerprint: (fingerprint: string) => Promise<void>;
  agentDownloadUrl: string;
  agentSha256: string;
  agentConfigJson: string;
  timeoutMs?: number;
}

/**
 * One-shot controlled TOFU SSH bootstrap from Cloudflare Worker to a fresh VM.
 * Pins the first observed SSH host key before authentication/exec and fails
 * closed on any host key mismatch.
 */
export async function runDedicatedV1TofuSshBootstrap(
  opts: DedicatedV1SshBootstrapOptions,
): Promise<{ fingerprint: string; stdout: string }> {
  const script = buildDedicatedV1BootstrapScript({
    agentDownloadUrl: opts.agentDownloadUrl,
    agentSha256: opts.agentSha256,
    agentConfigJson: opts.agentConfigJson,
  });

  return await new Promise((resolve, reject) => {
    const client = new Client();
    let observedFingerprint = "";
    let stdout = "";
    let stderr = "";
    let settled = false;

    const done = (
      err?: Error,
      res?: { fingerprint: string; stdout: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.end();
      } catch {
        // ignore close error
      }
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      done(new Error("ssh_bootstrap_timeout"));
    }, opts.timeoutMs ?? 120_000);

    client.on("error", (err: Error) => done(err));
    client.on("ready", () => {
      client.exec(script, (err, stream) => {
        if (err) return done(err);
        stream.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        stream.on("close", (code: number) => {
          if (code !== 0) {
            return done(
              new Error(`bootstrap_exit_${code}: ${stderr.slice(-500)}`),
            );
          }
          done(undefined, {
            fingerprint: observedFingerprint,
            stdout: stdout.trim(),
          });
        });
      });
    });

    client.connect({
      host: opts.host,
      port: opts.port,
      username: "root",
      privateKey: opts.privateKey,
      readyTimeout: 15_000,
      algorithms: {
        kex: [
          "ecdh-sha2-nistp256",
          "curve25519-sha256",
          "diffie-hellman-group14-sha256",
        ],
        serverHostKey: ["ssh-ed25519", "rsa-sha2-256", "rsa-sha2-512"],
        cipher: ["aes128-ctr", "aes256-ctr", "aes128-gcm@openssh.com"],
        hmac: ["hmac-sha2-256-etm@openssh.com", "hmac-sha2-256"],
        compress: ["none"],
      },
      hostVerifier: (keyBuf: Buffer, verifyCb?: (ok: boolean) => void) => {
        const fp = "SHA256:" +
          createHash("sha256").update(keyBuf).digest("base64");
        observedFingerprint = fp;
        if (
          opts.expectedPinnedFingerprint &&
          opts.expectedPinnedFingerprint !== fp
        ) {
          if (verifyCb) verifyCb(false);
          done(
            new Error(
              `TOFU_HOST_KEY_MISMATCH: pinned=${opts.expectedPinnedFingerprint} observed=${fp}`,
            ),
          );
          return false;
        }
        opts.onObservedFingerprint(fp).then(
          () => {
            if (verifyCb) verifyCb(true);
          },
          (err) => {
            if (verifyCb) verifyCb(false);
            done(err instanceof Error ? err : new Error(String(err)));
          },
        );
      },
    });
  });
}
