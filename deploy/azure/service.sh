#!/usr/bin/env bash
# Stops, starts or restarts one public keeper's systemd unit through Run
# Command (no SSH), and prints its state. Used by drill-failover.sh to take one
# keeper offline while the other one works.
#
# Usage: [KEEPER=2] deploy/azure/service.sh stop|start|restart|status
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/config.sh"
action="${1:-status}"
case "$action" in stop|start|restart|status) ;; *) echo "usage: service.sh stop|start|restart|status" >&2; exit 1 ;; esac

# RunShellScript passes --parameters to the script as $1.
az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
  --scripts 'set -eu
[ "$1" = status ] || systemctl "$1" parachute-keeper
echo "keeper $(systemctl is-active parachute-keeper || true) since $(systemctl show parachute-keeper -p StateChangeTimestamp --value)"' \
  --parameters "$action" \
  --query 'value[0].message' -o tsv
