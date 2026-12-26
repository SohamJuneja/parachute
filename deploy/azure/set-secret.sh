#!/usr/bin/env bash
# Writes the keeper's secret key to /etc/parachute/keeper.env on the VM (root
# only, 0600) and (re)starts the keeper. The secret never goes into
# cloud-init, the repo, or any output:
#   - it is read here from a local key file (e.g. .keys/public_keeper.json,
#     gitignored) into a shell variable, never echoed;
#   - it travels as a protected parameter of a managed run command. On Linux,
#     named parameters are set as environment variables for the script, and
#     ProtectedParameter is the field for "sensitive inputs to script such as
#     passwords, keys etc."
#     (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command-managed);
#   - the script on the VM writes the file with umask 077 and prints nothing
#     about it but its mode;
#   - the run command is deleted afterwards.
# The Azure CLI masks argument values in its local command log
# (~/.azure/commands: "command args: ... --protected-parameters {}").
#
# Usage: [KEEPER=2] deploy/azure/set-secret.sh [key file]   (default: KEY_FILE in config.sh)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/config.sh"
keyfile="${1:-$KEY_FILE}"
[ -f "$keyfile" ] || { echo "usage: [KEEPER=2] set-secret.sh [key json with a \"secret\" field] (default $KEY_FILE)" >&2; exit 1; }

secret="$(node -e 'const k=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!/^S[A-Z2-7]{55}$/.test(k.secret||"")) process.exit(2); process.stdout.write(k.secret)' "$keyfile")" \
  || { echo "no Stellar secret seed in $keyfile" >&2; exit 1; }
public="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).publicKey||"")' "$keyfile")"

remote='set -eu
umask 077
case "${KEEPER_SECRET:-}" in S*) ;; *) echo "KEEPER_SECRET missing"; exit 1 ;; esac
install -d -m 0700 -o root -g root /etc/parachute
printf "KEEPER_SECRET=%s\n" "$KEEPER_SECRET" > /etc/parachute/keeper.env.new
chmod 0600 /etc/parachute/keeper.env.new
mv -f /etc/parachute/keeper.env.new /etc/parachute/keeper.env
unset KEEPER_SECRET
stat -c "%n %a %U" /etc/parachute /etc/parachute/keeper.env
systemctl daemon-reload
systemctl restart parachute-keeper
sleep 5
systemctl is-active parachute-keeper'

echo "writing the keeper secret${public:+ for $public} to $VM:/etc/parachute/keeper.env"
az vm run-command create -g "$RG" --vm-name "$VM" -l "$LOCATION" --name set-keeper-secret \
  --script "$remote" --protected-parameters "KEEPER_SECRET=$secret" \
  --timeout-in-seconds 120 -o none
unset secret
az vm run-command show -g "$RG" --vm-name "$VM" --name set-keeper-secret --instance-view \
  --query 'instanceView.{state:executionState, exit:exitCode, output:output, error:error}' -o yaml
az vm run-command delete -g "$RG" --vm-name "$VM" --name set-keeper-secret --yes -o none
echo "run command deleted. Logs: deploy/azure/status.sh"
