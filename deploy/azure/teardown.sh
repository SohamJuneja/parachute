#!/usr/bin/env bash
# Deletes everything create.sh made for one keeper (KEEPER=1 or 2): the whole resource group (VM, OS disk,
# NIC, public IP, VNet, NSG). Billing for them stops once they are gone.
# Azure may also have created "NetworkWatcherRG" with a free network watcher
# for the region when the VNet was made; this script leaves it, and says so.
#
# Usage: [KEEPER=2] deploy/azure/teardown.sh [--yes]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/config.sh"

if [ "$(az group exists -n "$RG")" != "true" ]; then
  echo "resource group $RG does not exist: nothing to delete"
  exit 0
fi
echo "resource group $RG holds:"
az resource list -g "$RG" --query '[].{name:name, type:type}' -o table
if [ "${1:-}" != "--yes" ]; then
  read -r -p "Delete resource group $RG and everything in it? Type the group name to confirm: " answer
  [ "$answer" = "$RG" ] || { echo "not deleted"; exit 1; }
fi
az group delete -n "$RG" --yes
echo "deleted $RG"
if [ "$(az group exists -n NetworkWatcherRG)" = "true" ]; then
  echo "NetworkWatcherRG exists (Azure makes it for network monitoring; no charge for the watcher itself). Delete it with: az group delete -n NetworkWatcherRG"
fi
