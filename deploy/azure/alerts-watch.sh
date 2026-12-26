#!/usr/bin/env bash
# Subscribes a Telegram chat to an account on the running alerts service, as
# /watch from that chat would, and tells the chat. For drills
# (npm run drill:keeper -- --alerts-chat <id>). Through Run Command; the
# request goes to the service's inbox (keeper/src/alerts-admin.ts), so the
# service stays the only writer of the subscriptions file.
#
# Usage: deploy/azure/alerts-watch.sh <chat id> <C... account>
#        deploy/azure/alerts-watch.sh list
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ "${KEEPER:-1}" = 1 ] || { echo "the alerts service runs on keeper 1 only" >&2; exit 1; }
KEEPER=1
. "$here/config.sh"
op=watch
[ "${1:-}" = list ] && op=list
if [ "$op" = watch ]; then
  case "${1:-}" in ''|*[!0-9-]*) echo "usage: alerts-watch.sh <chat id> <C... account> | list" >&2; exit 1 ;; esac
  case "${2:-}" in C*) ;; *) echo "usage: alerts-watch.sh <chat id> <C... account> | list" >&2; exit 1 ;; esac
fi

# RunShellScript passes --parameters to the script as $1, $2, $3. The chat id
# goes as "c<id>": a group chat id is negative, and a leading "-" would read as a flag.
az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
  --scripts 'set -eu
cd /opt/parachute
if [ "$1" = list ]; then /usr/local/bin/node keeper/src/alerts-admin.ts list; else /usr/local/bin/node keeper/src/alerts-admin.ts watch "${2#c}" "$3"; fi' \
  --parameters "$op" "c${1:--}" "${2:--}" \
  --query 'value[0].message' -o tsv
