# Bake a LightNode image in each rental zone

No ISO, qcow2 or console file upload: LightNode creates a Custom Image directly from a **running** instance. Repeat steps 1–4 in Taipei II (`cn-taiwan-2`), Frankfurt (`ger-frankfurt-1`), Silicon Valley II (`us-siliconvalley-2`), Singapore (`sgp-singapore-1`) and São Paulo (`br-saopaulo-1`). Do not reuse one zone's UUID in another.

1. Create a small, temporary **Ubuntu 24.04 x86_64** VM in the rental zone. Use a disposable builder key and a restricted firewall. Never snapshot a tenant VM.
2. From a trusted local checkout, stream the script over SSH. Set `BUILDER_IP`, `AGENT_DOWNLOAD_URL` (HTTPS Linux amd64 release binary) and `AGENT_SHA256` (trusted release digest) locally. This example passes the URL through stdin, not a remote login history. Allow roughly a minute, depending on download speed.

   ```bash
   # Run in bash from the repository root; verify the builder SSH fingerprint.
   { printf 'export AGENT_DOWNLOAD_URL=%q AGENT_SHA256=%q\n' "$AGENT_DOWNLOAD_URL" "$AGENT_SHA256"; cat apps/dedicated-agent/bake-lightnode-image.sh; } | ssh root@"$BUILDER_IP" bash -se
   ssh root@"$BUILDER_IP" 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'
   ```

   The script installs curl/CA certificates/tar/gzip, Temurin JRE 21, the verified agent, `xmcl-mc`, its directories and a **disabled** systemd unit. No `agent.json` or rental credentials are baked. For JRE-only images, use `ssh root@"$BUILDER_IP" bash -se < apps/dedicated-agent/bake-lightnode-image.sh` instead.
3. Keep the builder **powered ON**. In the LightNode Console select the instance → **Create Custom Image**, name it with the region and release, and wait for the image to be ready. Do not reboot after `cloud-init clean`: the live builder retains its SSH identity; cloud-init must replace inherited host keys on clone first boot.
4. Copy the `img-...` image UUID. The ready image is independent of the builder: release the builder. Before enabling the regional profile, launch a disposable clone using a different login key. Via console run `cloud-init status --wait` and `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`; reject the image if the fingerprint matches the builder, the disposable builder login key still grants access, or `systemctl is-enabled xmcl-dedicated-agent.service` does not report `disabled`. Release the clone and destroy the builder login key. Set **only** `MOT_V1_LIGHTNODE_REGION_PROFILES_JSON[regionCode].imageResourceUUID` to the new UUID in your deployment configuration; retain existing SSH key/firewall fields and other regions, then deploy.

On allocation, bootstrap writes private per-VM config and starts the service. With matching artifacts it downloads **zero binaries**; ~2–3 s is a bootstrap target after SSH readiness, not a VM provisioning guarantee. To upgrade the agent, update the deployment's URL and SHA-256 together. An old image downloads and verifies the replacement before renaming it into place; re-baking is optional and restores the zero-download path.
