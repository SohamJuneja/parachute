# Settings shared by the deploy/azure scripts. Source it; do not run it.
# KEEPER picks one of the public keepers (default 1); each has its own region,
# resource group, VM and key. Override any setting in the environment, e.g.
#   KEEPER=2 deploy/azure/status.sh
#   LOCATION=norwayeast deploy/azure/create.sh

# Azure for Students allows a handful of regions through the policy
# "Allowed resource deployment regions" (az policy assignment list); B1s is
# offered in all of them (az vm list-skus --size Standard_B1s). The two
# keepers sit in different regions, so one region's outage stops only one.
: "${KEEPER:=1}"
case "$KEEPER" in
  1)
    : "${LOCATION:=italynorth}"
    : "${RG:=parachute-keeper-rg}"
    : "${VM:=parachute-keeper}"
    : "${KEY_FILE:=.keys/public_keeper.json}"
    ;;
  2)
    : "${LOCATION:=malaysiawest}"
    : "${RG:=parachute-keeper-2-rg}"
    : "${VM:=parachute-keeper-2}"
    : "${KEY_FILE:=.keys/public_keeper_2.json}"
    ;;
  *)
    echo "KEEPER must be 1 or 2 (got $KEEPER)" >&2
    exit 1
    ;;
esac
# Free for 12 months: "750 hours each of B1s ... burstable VMs"
# (https://azure.microsoft.com/en-us/free/students/). 1 vCPU, 1 GiB. The 750
# hours a month cover one VM running all month, so the second is billed.
: "${SIZE:=Standard_B1s}"
: "${IMAGE:=Canonical:ubuntu-24_04-lts:server:latest}"
# Standard SSD, 30 GiB: billed as an E4 (32 GiB) disk.
: "${OS_DISK_SKU:=StandardSSD_LRS}"
: "${OS_DISK_GB:=30}"
: "${VNET:=$VM-vnet}"
: "${SUBNET:=keeper}"
: "${NSG:=$VM-nsg}"
: "${PIP:=$VM-ip}"
: "${NIC:=$VM-nic}"
: "${OS_DISK:=$VM-osdisk}"
# The public repo the VM clones and the branch it runs.
: "${REPO:=https://github.com/SohamJuneja/parachute.git}"
: "${BRANCH:=main}"
: "${UNIT:=parachute-keeper}"

export KEEPER LOCATION RG VM KEY_FILE SIZE IMAGE OS_DISK_SKU OS_DISK_GB VNET SUBNET NSG PIP NIC OS_DISK REPO BRANCH UNIT
