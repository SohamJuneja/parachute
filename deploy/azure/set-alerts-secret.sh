#!/usr/bin/env bash
# Writes the Telegram bot token to /etc/parachute/alerts.env on the Italy North
# VM (root only, 0600), installs the parachute-alerts unit from the VM's
# checkout, and (re)starts it. Keeper 1 only: one copy of the alerts service,
# so no alert is sent twice.
#
# The token never goes into the repo, a file on this machine, or any output:
#   - it is read from a hidden prompt (read -s), or from stdin when stdin is
#     not a terminal (e.g. piped from a password manager);
#   - it is checked here with the Bot API's getMe, passed to node in the
#     environment, not as an argument, and only the bot's username is printed;
#   - it travels to the VM as a protected parameter of a managed run command,
#     as the keeper key does in set-secret.sh
#     (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command-managed),
#     and the run command is deleted afterwards.
# The bot's username (not a secret) goes into deployments/alerts.json, which
# /protect reads for its "Get alerts on Telegram" link.
#
# Usage: deploy/azure/set-alerts-secret.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ "${KEEPER:-1}" = 1 ] || { echo "the alerts service runs on keeper 1 (Italy North) only, so nothing is sent twice" >&2; exit 1; }
KEEPER=1
. "$here/config.sh"
root="$(cd "$here/../.." && pwd)"

if [ -t 0 ]; then
  read -rsp "Telegram bot token from BotFather (input hidden): " token
  echo
else
  IFS= read -r token
fi
case "$token" in
  [0-9]*:*) ;;
  *) echo "that does not look like a bot token (digits, a colon, then about 35 characters)" >&2; exit 1 ;;
esac

bot="$(TG_TOKEN="$token" node -e '
const t = process.env.TG_TOKEN; delete process.env.TG_TOKEN;
fetch(`https://api.telegram.org/bot${t}/getMe`).then((r) => r.json()).then((j) => {
  if (!j.ok || !j.result?.username) { console.error(`getMe refused the token: ${j.description ?? "no username"}`); process.exit(1); }
  process.stdout.write(j.result.username);
}).catch((e) => { console.error(`getMe failed: ${e.message}`); process.exit(1); });')" || { unset token; exit 1; }
echo "token accepted by Telegram for @$bot"

node -e 'const fs = require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify({ bot: process.argv[2], service: "keeper/src/alerts-service.ts on the Italy North VM (deploy/azure/set-alerts-secret.sh)" }, null, 2) + "\n");' "$root/deployments/alerts.json" "$bot"
echo "wrote deployments/alerts.json (bot @$bot): commit it so /protect shows the link"

remote='set -eu
umask 077
case "${TELEGRAM_BOT_TOKEN:-}" in [0-9]*:*) ;; *) echo "TELEGRAM_BOT_TOKEN missing"; exit 1 ;; esac
install -d -m 0700 -o root -g root /etc/parachute
printf "TELEGRAM_BOT_TOKEN=%s\n" "$TELEGRAM_BOT_TOKEN" > /etc/parachute/alerts.env.new
chmod 0600 /etc/parachute/alerts.env.new
mv -f /etc/parachute/alerts.env.new /etc/parachute/alerts.env
unset TELEGRAM_BOT_TOKEN
install -m 0644 -o root -g root /opt/parachute/deploy/azure/parachute-alerts.service /etc/systemd/system/parachute-alerts.service
systemctl daemon-reload
systemctl enable parachute-alerts >/dev/null 2>&1
systemctl restart parachute-alerts
sleep 10
stat -c "%n %a %U" /etc/parachute/alerts.env
echo "alerts $(systemctl is-active parachute-alerts || true)"
journalctl -u parachute-alerts -o cat --no-pager -n 3 | cut -c1-400'

echo "writing the bot token to $VM:/etc/parachute/alerts.env"
az vm run-command create -g "$RG" --vm-name "$VM" -l "$LOCATION" --name set-alerts-secret \
  --script "$remote" --protected-parameters "TELEGRAM_BOT_TOKEN=$token" \
  --timeout-in-seconds 180 -o none
unset token
az vm run-command show -g "$RG" --vm-name "$VM" --name set-alerts-secret --instance-view \
  --query 'instanceView.{state:executionState, exit:exitCode, output:output, error:error}' -o yaml
az vm run-command delete -g "$RG" --vm-name "$VM" --name set-alerts-secret --yes -o none
echo "run command deleted. Logs: UNIT=parachute-alerts deploy/azure/status.sh"
