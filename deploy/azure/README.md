# Public keeper on an Azure VM

The public keeper is `npm run keeper:service` (`keeper/src/service.ts`) under systemd on one small Ubuntu VM. Every setting is in `config.sh`.

| Script | What it does |
|---|---|
| `create.sh` | Resource group, NSG with no inbound allow rule, VNet, Standard static public IP, NIC, and an Ubuntu 24.04 `Standard_B1s` VM. cloud-init (`cloud-init.yaml`) installs Node 22 from nodejs.org (checked against `SHASUMS256.txt`) and git, adds 2 GiB of swap, clones the repo, runs `npm ci` and installs the `parachute-keeper` unit. The unit does not start without a key. |
| `set-secret.sh <key.json>` | Writes `KEEPER_SECRET` to `/etc/parachute/keeper.env` (root only, 0600) through a managed run command with a protected parameter, restarts the keeper, then deletes the run command. |
| `status.sh [lines] [text]` | Service state and the latest JSON log lines, e.g. `status.sh 5 '"msg":"rescue"'`. |
| `update.sh` | Moves the VM to the latest commit of `BRANCH`, runs `npm ci`, restarts the keeper. |
| `teardown.sh` | Deletes the resource group and everything in it. |

```sh
az login
deploy/azure/create.sh
deploy/azure/set-secret.sh .keys/public_keeper.json
deploy/azure/status.sh
npm run drill:keeper            # a fresh protected loan, a price drop, and the keeper's rescue
deploy/azure/status.sh 3 '"msg":"rescue"'
```

## Choices

- **No inbound ports.** The NSG has no allow rule, so only Azure's default rules apply, and they deny inbound traffic from the internet. cloud-init also disables sshd. The VM is managed only with `az vm run-command`, which needs no open port ("one of the only ways to troubleshoot and remediate a virtual machine that doesn't have the RDP or SSH port open", https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command). The SSH key Azure requires at creation is generated in a temporary directory and deleted.
- **A public IP, for outbound only.** In a virtual network made today, subnets are private by default and a VM needs an explicit outbound method; a Standard public IP on the NIC is one of them, and a NAT gateway is the one Microsoft recommends for most cases (https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access). For one VM the IP is far cheaper. The keeper needs outbound HTTPS to Stellar RPC and Horizon, GitHub, npm and nodejs.org, and Run Command needs outbound 443 to return its output.
- **The key.** It is never in cloud-init, the repo or any output. On Linux a managed run command sets its named parameters as environment variables for the script, and protected parameters are the field for "sensitive inputs to script such as passwords, keys etc." (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command-managed). systemd reads the root-only file and starts the keeper as the unprivileged `parachute` user.
- **Region.** Azure for Students subscriptions carry the policy "Allowed resource deployment regions" (see `az policy assignment list`). This subscription allows norwayeast, indonesiacentral, austriaeast, malaysiawest and italynorth. `Standard_B1s` is offered in all five (`az vm list-skus --size Standard_B1s`); italynorth had the lowest list prices on 2026-12-24.
- **Restarts.** `Restart=always`. The service keeps its state in memory and rebuilds it from chain data, so a restart costs one rescan of the guard's events.

## Cost

Azure for Students: "$100 credit to use on Azure services within 12 months", "No credit card required", and "750 hours each of B1s ... burstable VMs" free for 12 months (https://azure.microsoft.com/en-us/free/students/). When charges use up the spending limit, "your Azure virtual machines are stopped and de-allocated" (https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit). Nothing is billed to a card.

List prices for italynorth from the Azure Retail Prices API (https://prices.azure.com/api/retail/prices), 2026-12-24, for a 730-hour month:

| Resource | List price | Expected |
|---|---|---|
| `Standard_B1s` VM | $0.012 an hour, $8.76 a month | $0 within the 750 free hours |
| Standard static IPv4 public IP | $0.005 an hour, $3.65 a month | $3.65 from the credit |
| OS disk, Standard SSD 30 GiB (billed as E4, 32 GiB) | $2.40 a month, plus $0.002 per 10,000 operations | about $2.50 from the credit |
| Data out | $0.083 a GB after any free amount | under $1 (the keeper sends small RPC requests; an estimate, not measured yet) |

About $6 to $7 a month in total, from the $100 credit. Checked on 2026-12-24 for free amounts of managed disks (such as P6 64 GiB SSD) and public IP hours: the Students page lists only the B1s hours among compute and network items, the free services page's list does not render outside the portal, and Microsoft documents no CLI or API for the portal's Free services blade (https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/check-free-service-usage). So these rows assume no free disk or IP, and use the cheapest disk that fits. The portal's Free services blade shows the real meters once the VM runs.
