#!/usr/bin/env bash
# Creates the public keeper VM: a resource group, a VNet with an NSG that has
# no inbound allow rule, a Standard static public IP (outbound only, see
# below), and an Ubuntu 24.04 Standard_B1s VM whose cloud-init installs Node 22,
# clones the repo, runs npm ci and installs the systemd unit. The keeper does
# not start until ./set-secret.sh writes its key.
#
# Outbound: a VM in a new virtual network has no default outbound access
# ("new virtual networks default to using private subnets", for API versions
# after March 31, 2026); a Standard public IP on the NIC is one of the explicit
# methods (https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access).
# A NAT gateway is the other common one, at a far higher price. Run Command
# itself needs outbound 443 to return output
# (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command).
#
# Usage: [KEEPER=2] deploy/azure/create.sh   (settings: deploy/azure/config.sh)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=config.sh
. "$here/config.sh"

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

sub="$(az account show --query '{n:name,s:state}' -o tsv)"
case "$sub" in *Enabled) ;; *) echo "subscription is not Enabled: $sub" >&2; exit 1 ;; esac
say "subscription: $sub"

for ns in Microsoft.Compute Microsoft.Network; do
  if [ "$(az provider show -n "$ns" --query registrationState -o tsv)" != "Registered" ]; then
    say "registering resource provider $ns (no cost)"
    az provider register -n "$ns" --wait -o none
  fi
done

say "resource group $RG in $LOCATION"
az group create -n "$RG" -l "$LOCATION" -o none

say "network security group $NSG (no inbound allow rules: only Azure's defaults, which deny inbound from the internet)"
az network nsg create -g "$RG" -n "$NSG" -l "$LOCATION" -o none

say "virtual network $VNET, subnet $SUBNET"
az network vnet create -g "$RG" -n "$VNET" -l "$LOCATION" --address-prefixes 10.42.0.0/24 \
  --subnet-name "$SUBNET" --subnet-prefixes 10.42.0.0/26 --network-security-group "$NSG" -o none

say "public IP $PIP (Standard, static; for outbound traffic)"
az network public-ip create -g "$RG" -n "$PIP" -l "$LOCATION" --sku Standard --allocation-method Static --version IPv4 -o none

say "NIC $NIC"
az network nic create -g "$RG" -n "$NIC" -l "$LOCATION" --vnet-name "$VNET" --subnet "$SUBNET" \
  --network-security-group "$NSG" --public-ip-address "$PIP" -o none

# Azure needs an admin credential for a Linux VM. Give it a one-time SSH key
# and throw the private half away: nobody can log in (port 22 is closed and
# cloud-init disables sshd anyway). Management is az vm run-command only.
keydir="$(mktemp -d)"
trap 'rm -rf -- "$keydir"' EXIT
ssh-keygen -q -t rsa -b 4096 -N "" -C "parachute-keeper-unused" -f "$keydir/k"

init="$keydir/cloud-init.yaml"
sed -e "s#__REPO__#$REPO#" -e "s#__BRANCH__#$BRANCH#" "$here/cloud-init.yaml" > "$init"

say "VM $VM ($SIZE, $IMAGE, $OS_DISK_SKU ${OS_DISK_GB} GiB OS disk $OS_DISK); cloud-init clones $REPO@$BRANCH"
az vm create -g "$RG" -n "$VM" -l "$LOCATION" --size "$SIZE" --image "$IMAGE" \
  --nics "$NIC" --os-disk-name "$OS_DISK" --os-disk-size-gb "$OS_DISK_GB" --storage-sku "$OS_DISK_SKU" \
  --os-disk-delete-option Delete \
  --admin-username keeper --ssh-key-values "$keydir/k.pub" \
  --custom-data "$init" -o none

say "waiting for cloud-init (Node 22, git clone, npm ci); this takes several minutes on a B1s"
az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
  --scripts 'cloud-init status --wait >/dev/null; cloud-init status --long | head -5; tail -n 3 /var/log/cloud-init-output.log; systemctl is-enabled parachute-keeper' \
  --query 'value[0].message' -o tsv

say "done. Next: deploy/azure/set-secret.sh <path to a key JSON with a \"secret\" field>"
