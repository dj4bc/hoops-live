#!/bin/sh
# Install or update the Hoops Ops agent. Run as root from this folder:
#   Linode:  OPS_TOKEN=<the Worker's AGENT_TOKEN> sh install.sh
#   Homelab: OPS_TOKEN=<the Worker's AGENT_TOKEN_HOMELAB> FOULS_DIR=<scraper OUT_DIR> \
#            AGENT_SERVICES=foul-scraper.service,caddy.service,cloudflared.service AGENT_CERTS= PUSH_UNIT= sh install.sh
# The optional settings are written to /etc/ops-agent.env on the first install only.
# It adds a user, a timer and one config file. It does not touch the scraper, push-alerts or Caddy.
# Remove: systemctl disable --now ops-agent.timer && rm -rf /opt/ops-agent /etc/ops-agent.env /etc/systemd/system/ops-agent.* && userdel opsagent
set -eu
cd "$(dirname "$0")"
id opsagent >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin opsagent
install -d -m 755 /opt/ops-agent
install -m 644 ops-agent.mjs /opt/ops-agent/ops-agent.mjs
if [ ! -f /etc/ops-agent.env ]; then
  : "${OPS_TOKEN:?set OPS_TOKEN for the first install}"
  umask 077
  printf 'OPS_URL=%s\nOPS_TOKEN=%s\n' "${OPS_URL:-https://ops.adamforb.es/api/heartbeat}" "$OPS_TOKEN" > /etc/ops-agent.env
  for v in FOULS_DIR AGENT_SERVICES AGENT_CERTS PUSH_UNIT; do
    eval "set_=\${$v+x}"
    if [ -n "$set_" ]; then eval "printf '%s=%s\n' $v \"\$$v\"" >> /etc/ops-agent.env; fi
  done
  chmod 600 /etc/ops-agent.env
fi
install -m 644 ops-agent.service ops-agent.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ops-agent.timer
systemctl start ops-agent.service || true
systemctl --no-pager status ops-agent.service | head -12
