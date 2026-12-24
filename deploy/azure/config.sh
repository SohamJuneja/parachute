# Settings shared by the deploy/azure scripts. Source it; do not run it.
# Override any of them in the environment, e.g. LOCATION=norwayeast ./create.sh

# Azure for Students allows a handful of regions through the policy
# "Allowed resource deployment regions" (az policy assignment list); B1s is
# offered in all of them (az vm list-skus --size Standard_B1s).
: "${LOCATION:=italynorth}"
: "${RG:=parachute-keeper-rg}"
: "${VM:=parachute-keeper}"
# Free for 12 months: "750 hours each of B1s ... burstable VMs"
# (https://azure.microsoft.com/en-us/free/students/). 1 vCPU, 1 GiB.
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

export LOCATION RG VM SIZE IMAGE OS_DISK_SKU OS_DISK_GB VNET SUBNET NSG PIP NIC OS_DISK REPO BRANCH UNIT
