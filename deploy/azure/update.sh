#!/usr/bin/env bash
# Moves the VM's checkout to the latest commit of BRANCH (default main), runs
# npm ci and restarts the keeper. Through Run Command; no SSH.
#
# Usage: [KEEPER=2] [BRANCH=main] deploy/azure/update.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/config.sh"

az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
  --scripts 'set -eu
cd /opt/parachute
sudo -u parachute -H git fetch --depth 1 origin "$1"
sudo -u parachute -H git checkout -B "$1" FETCH_HEAD
sudo -u parachute -H env PATH=/usr/local/bin:/usr/bin:/bin npm ci --no-audit --no-fund >/tmp/npm-ci.log 2>&1 || { tail -n 20 /tmp/npm-ci.log; exit 1; }
systemctl restart parachute-keeper
sleep 5
echo "repo $(sudo -u parachute git rev-parse --short HEAD) on $1; keeper $(systemctl is-active parachute-keeper)"' \
  --parameters "$BRANCH" \
  --query 'value[0].message' -o tsv
