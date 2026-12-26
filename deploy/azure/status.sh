#!/usr/bin/env bash
# A unit's state (UNIT, default parachute-keeper; UNIT=parachute-alerts for the alerts service) and its latest JSON log lines, through Run Command
# (no SSH). Azure keeps only the last 4,096 bytes of output
# (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command).
#
# Usage: [KEEPER=2] [UNIT=parachute-alerts] deploy/azure/status.sh [lines] [fixed string to grep for]
#   deploy/azure/status.sh 5 '"msg":"rescue"'
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/config.sh"
lines="${1:-12}"
pattern="${2:--}"
case "$lines" in ''|*[!0-9]*) echo "lines must be a number" >&2; exit 1 ;; esac

case "$UNIT" in parachute-keeper|parachute-alerts) ;; *) echo "UNIT must be parachute-keeper or parachute-alerts" >&2; exit 1 ;; esac

# RunShellScript passes --parameters to the script as $1, $2, $3.
az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
  --scripts 'systemctl show "$3" -p ActiveState -p SubState -p NRestarts -p ExecMainStartTimestamp
cd /opt/parachute && echo "repo $(sudo -u parachute git rev-parse --short HEAD) $(sudo -u parachute git rev-parse --abbrev-ref HEAD)"
if [ "$2" != "-" ]; then journalctl -u "$3" -o cat --no-pager | grep -F -- "$2" | tail -n "$1"
else journalctl -u "$3" -o cat --no-pager -n "$1"; fi' \
  --parameters "$lines" "$pattern" "$UNIT" \
  --query 'value[0].message' -o tsv
