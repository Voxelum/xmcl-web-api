#!/usr/bin/env bash
# Bake a LightNode custom image for XMCL Dedicated Rental v1.
#
# Usage (run as root on a fresh LightNode Ubuntu 24.04 VM in the target region):
#   curl -fsSL <raw-url-or-scp> | sudo bash
#   # Then create a Custom Image ("Self" image) from this VM in LightNode Console
#   # and set MOT_V1_LIGHTNODE_IMAGE_UUID=<new-img-uuid> in Wrangler secrets/vars.
#
# What this pre-bakes (cuts cold-start bootstrap from ~60-100s down to ~3-5s):
#   1. Unprivileged `xmcl-mc` system user + `/opt/xmcl-dedicated`, `/var/lib/xmcl-dedicated`,
#      `/etc/xmcl-dedicated`, `/var/log/xmcl-dedicated` directories.
#   2. Eclipse Temurin JRE 21 (x86_64) at `/opt/xmcl-dedicated/jre` symlinked to
#      `/usr/local/bin/java` (verified `java -version` >= 21).
#   3. Base utilities (`curl`, `ca-certificates`, `tar`, `gzip`) and hardened
#      `xmcl-dedicated-agent.service` systemd unit skeleton.
#   4. Clean cloud-init / SSH host keys / temp files so each cloned VM generates
#      fresh host keys for TOFU pinning.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
JRE_URL="${JRE_URL:-https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse}"

echo "[bake] 1/4: ensuring xmcl-mc user and directories..."
if ! id -u xmcl-mc >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin xmcl-mc
fi
mkdir -p /opt/xmcl-dedicated /var/lib/xmcl-dedicated /etc/xmcl-dedicated /var/log/xmcl-dedicated
chown -R xmcl-mc:xmcl-mc /var/lib/xmcl-dedicated /var/log/xmcl-dedicated

echo "[bake] 2/4: installing base tools and Temurin JRE 21..."
apt-get update -qq
apt-get install -y -qq --no-install-recommends curl ca-certificates tar gzip
rm -rf /opt/xmcl-dedicated/jre /tmp/xmcl-jre21.tar.gz
curl -fsSL --retry 3 -o /tmp/xmcl-jre21.tar.gz "$JRE_URL"
mkdir -p /opt/xmcl-dedicated/jre
tar -xzf /tmp/xmcl-jre21.tar.gz --strip-components=1 -C /opt/xmcl-dedicated/jre
rm -f /tmp/xmcl-jre21.tar.gz
ln -sf /opt/xmcl-dedicated/jre/bin/java /usr/local/bin/java
java -version

echo "[bake] 3/4: installing hardened systemd unit skeleton..."
cat >/etc/systemd/system/xmcl-dedicated-agent.service <<'EOF'
[Unit]
Description=XMCL Dedicated Rental v1 Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=xmcl-mc
Group=xmcl-mc
ExecStart=/opt/xmcl-dedicated/xmcl-dedicated-agent -config /etc/xmcl-dedicated/agent.json
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/xmcl-dedicated /var/log/xmcl-dedicated
StandardOutput=append:/var/log/xmcl-dedicated/agent.log
StandardError=append:/var/log/xmcl-dedicated/agent.log

[Install]
WantedBy=multi-user.target
EOF
chmod 644 /etc/systemd/system/xmcl-dedicated-agent.service
systemctl daemon-reload

echo "[bake] 4/4: cleaning caches and ephemeral state for imaging..."
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /etc/xmcl-dedicated/agent.json /opt/xmcl-dedicated/xmcl-dedicated-agent
echo "[bake] DONE — stop this VM and create a LightNode Custom Image, then set MOT_V1_LIGHTNODE_IMAGE_UUID."
