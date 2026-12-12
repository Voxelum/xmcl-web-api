#!/usr/bin/env bash
# Run only on a fresh LightNode Ubuntu 24.04 x86_64 builder in the target zone.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
base=/opt/xmcl-dedicated
unit=xmcl-dedicated-agent.service
[[ $EUID == 0 && $(uname -m) == x86_64 && ! -e /etc/xmcl-dedicated/agent.json ]] || { echo 'Requires root on a fresh x86_64 builder' >&2; exit 1; }
if [[ -n ${AGENT_DOWNLOAD_URL:-}${AGENT_SHA256:-} ]]; then
  [[ ${AGENT_DOWNLOAD_URL:-} == https://* && ${AGENT_SHA256:-} =~ ^[[:xdigit:]]{64}$ ]] || { echo 'Supply both HTTPS agent URL and SHA-256' >&2; exit 1; }
fi
ci_rc=0
cloud-init status --wait >/dev/null || ci_rc=$?
# cloud-init exits 2 on recoverable warnings (seen on LightNode Ubuntu 24.04)
[[ $ci_rc -eq 0 || $ci_rc -eq 2 ]] || { echo "cloud-init failed with exit $ci_rc" >&2; exit "$ci_rc"; }
id -u xmcl-mc >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin xmcl-mc
install -d "$base" /etc/xmcl-dedicated
install -d -o xmcl-mc -g xmcl-mc /var/lib/xmcl-dedicated /var/log/xmcl-dedicated
apt-get update -qq
apt-get install -y -qq --no-install-recommends curl ca-certificates tar gzip
work=$(mktemp -d "$base/.bake.XXXXXX")
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/jre.tar.gz" "${JRE_URL:-https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse}"
mkdir "$work/jre"
tar -xzf "$work/jre.tar.gz" --strip-components=1 -C "$work/jre" --no-same-owner
"$work/jre/bin/java" -version 2>&1 | grep -E 'version "21([.+-]|")'
if [[ -d $base/jre ]]; then mv "$base/jre" "$work/previous-jre"; fi
mv "$work/jre" "$base/jre"
ln -sfn "$base/jre/bin/java" /usr/local/bin/java
if [[ -n ${AGENT_DOWNLOAD_URL:-} ]]; then
  curl -fsSL --retry 3 -o "$work/agent" "$AGENT_DOWNLOAD_URL"
  echo "$AGENT_SHA256  $work/agent" | sha256sum -c -
  chmod 755 "$work/agent"
  mv -f "$work/agent" "$base/xmcl-dedicated-agent"
else
  rm -f "$base/xmcl-dedicated-agent"
fi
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
PrivateTmp=true
ReadWritePaths=/var/lib/xmcl-dedicated /var/log/xmcl-dedicated
StandardOutput=append:/var/log/xmcl-dedicated/agent.log
StandardError=append:/var/log/xmcl-dedicated/agent.log

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl disable --now "$unit"
apt-get clean
# Re-run cloud-init's SSH module on clones. Do not stop or rekey live sshd.
printf 'ssh_deletekeys: true\n' >/etc/cloud/cloud.cfg.d/99-xmcl-hostkeys.cfg
cloud-init clean --logs --seed --machine-id
sync
echo 'Keep this VM ON. Create Custom Image in its zone; wait until Ready before releasing the VM.'
