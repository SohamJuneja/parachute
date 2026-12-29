#!/usr/bin/env bash
# Failover drill for the two public keepers: stops one keeper's service, runs
# npm run drill:keeper (or, with --oz, npm run drill:oz: an OpenZeppelin smart
# account protected through the Parachute policy) with the OTHER keeper as
# --keeper (a fresh protected loan, a price drop, and the guard's rescue event
# must name that keeper), then starts the stopped keeper again, also when the
# drill fails.
#
# Usage: deploy/azure/drill-failover.sh [keeper to stop: 1 or 2, default 1] [--oz] [drill args, e.g. --pool blend]
# Keeper N is entry N of deployments/public-keeper.json and KEEPER=N in
# config.sh. drill:oz's --self is refused here: the drill key's own rescue
# would prove nothing about the keeper left running.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
stop="${1:-1}"
case "$stop" in 1) other=2 ;; 2) other=1 ;; *) echo "usage: drill-failover.sh [1|2] [--oz] [drill args]" >&2; exit 1 ;; esac
drill=drill:keeper
args=()
for a in "${@:2}"; do
  case "$a" in
    --oz) drill=drill:oz ;;
    --self) echo "drill-failover.sh: --self is not a failover drill (the drill key would rescue, not keeper $other)" >&2; exit 1 ;;
    *) args+=("$a") ;;
  esac
done
other_key="$(cd "$root" && node -e 'const k=JSON.parse(require("fs").readFileSync("deployments/public-keeper.json","utf8")).keepers[Number(process.argv[1])-1]; if(!k) process.exit(2); process.stdout.write(k.keeper)' "$other")"

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
say "stopping keeper $stop"
KEEPER=$stop "$here/service.sh" stop
trap 'say "starting keeper $stop again"; KEEPER=$stop "$here/service.sh" start' EXIT
say "keeper $other ($other_key) stays on:"
KEEPER=$other "$here/service.sh" status
cd "$root"
say "running npm run $drill with --keeper $other_key ${args[*]:-}"
npm run "$drill" -- --keeper "$other_key" ${args[@]+"${args[@]}"}
