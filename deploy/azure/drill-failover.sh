#!/usr/bin/env bash
# Failover drill for the two public keepers: stops one keeper's service, runs
# npm run drill:keeper with the OTHER keeper as --keeper (a fresh protected
# loan, a price drop, and the guard's rescue event must name that keeper),
# then starts the stopped keeper again, also when the drill fails.
#
# Usage: deploy/azure/drill-failover.sh [keeper to stop: 1 or 2, default 1] [drill:keeper args, e.g. --pool blend]
# Keeper N is entry N of deployments/public-keeper.json and KEEPER=N in
# config.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
stop="${1:-1}"
case "$stop" in 1) other=2 ;; 2) other=1 ;; *) echo "usage: drill-failover.sh [1|2]" >&2; exit 1 ;; esac
other_key="$(cd "$root" && node -e 'const k=JSON.parse(require("fs").readFileSync("deployments/public-keeper.json","utf8")).keepers[Number(process.argv[1])-1]; if(!k) process.exit(2); process.stdout.write(k.keeper)' "$other")"

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
say "stopping keeper $stop"
KEEPER=$stop "$here/service.sh" stop
trap 'say "starting keeper $stop again"; KEEPER=$stop "$here/service.sh" start' EXIT
say "keeper $other ($other_key) stays on:"
KEEPER=$other "$here/service.sh" status
cd "$root"
npm run drill:keeper -- --keeper "$other_key" "${@:2}"
