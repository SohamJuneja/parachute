# Public keepers on Azure VMs

There are two public keepers, each `npm run keeper:service` (`keeper/src/service.ts`) under systemd on its own small Ubuntu VM, in a different Azure region and with its own key. They run the same code and watch the same loans; the first to send a rescue lands it, and the guard refuses the other's (the loan is no longer under its trigger). Both are listed in `deployments/public-keeper.json`, which the status badge and `npm run drill:keeper` read.

| `KEEPER` | Name | Region | Resource group, VM | Key file (gitignored) | Account |
|---|---|---|---|---|---|
| 1 (default) | Italy North | italynorth | `parachute-keeper-rg`, `parachute-keeper` | `.keys/public_keeper.json` | GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD |
| 2 | Malaysia West | malaysiawest | `parachute-keeper-2-rg`, `parachute-keeper-2` | `.keys/public_keeper_2.json` | GCGSAFWZ5N62GIIHIHICZQO663LPRSXDPMXAMN2KS4ONMXUYPIBWUTZY |

Every script takes `KEEPER=1` or `KEEPER=2` from the environment; the settings for each are in `config.sh`.

| Script | What it does |
|---|---|
| `create.sh` | Resource group, NSG with no inbound allow rule, VNet, Standard static public IP, NIC, and an Ubuntu 24.04 `Standard_B1s` VM. cloud-init (`cloud-init.yaml`) installs Node 22 from nodejs.org (checked against `SHASUMS256.txt`) and git, adds 2 GiB of swap, clones the repo, runs `npm ci` and installs the `parachute-keeper` unit. The unit does not start without a key. |
| `set-secret.sh [key.json]` | Writes `KEEPER_SECRET` to `/etc/parachute/keeper.env` (root only, 0600) through a managed run command with a protected parameter, restarts the keeper, then deletes the run command. |
| `status.sh [lines] [text]` | Service state and the latest JSON log lines, e.g. `status.sh 5 '"msg":"rescue"'`. `UNIT=parachute-alerts` for the alerts service. |
| `update.sh` | Moves the VM to the latest commit of `BRANCH`, runs `npm ci`, restarts the keeper, and the alerts service where it is installed (its unit file refreshed). |
| `service.sh stop\|start\|restart\|status` | Stops, starts or restarts the keeper's unit, or prints its state. |
| `drill-failover.sh [1\|2] [--oz] [--pool blend]` | Stops that keeper, runs `npm run drill:keeper -- --keeper <the other one>` (a fresh protected loan, a price drop, and the rescue must come from the keeper still running), then starts the stopped keeper again, also when the drill fails. `--pool blend` runs it on Blend's TestnetV2 pool instead (no lock, no price drop: the loan opens under its trigger). `--oz` runs `npm run drill:oz` instead, so the rescue is of an OpenZeppelin smart account. |
| `set-alerts-secret.sh` | Keeper 1 only. Reads the Telegram bot token from a hidden prompt, checks it with the Bot API's `getMe`, writes it to `/etc/parachute/alerts.env` (root only, 0600) through a managed run command with a protected parameter, installs `parachute-alerts.service` from the checkout and starts it. Prints the bot's username for `deployments/alerts.json`. |
| `alerts-watch.sh <chat id> <account>\|list` | Subscribes a chat to an account on the alerts service, as `/watch` from that chat would (the chat is told), or lists the subscriptions. `npm run drill:keeper -- --alerts-chat <id>` uses it. |
| `teardown.sh` | Deletes the resource group and everything in it. |

```sh
az login
deploy/azure/create.sh                       # keeper 1
deploy/azure/set-secret.sh                   # .keys/public_keeper.json
KEEPER=2 deploy/azure/create.sh              # keeper 2, another region
KEEPER=2 deploy/azure/set-secret.sh          # .keys/public_keeper_2.json
KEEPER=2 deploy/azure/status.sh
npm run drill:keeper                         # a fresh protected loan, a price drop, and a public keeper's rescue
deploy/azure/drill-failover.sh 1             # keeper 1 stopped: keeper 2 must rescue
npm run drill:keeper -- --pool blend         # the same on Blend's TestnetV2 pool (the oracle lock is often busy on the demo pool)
deploy/azure/status.sh 3 '"msg":"rescue"'
```

## What a keeper does

On every new ledger a run (`packages/core/src/keeper-run.ts`) covers both guards in `deployments/testnet.json`: the demo pool's and the one for Blend's own TestnetV2 pool (`blendTestnetPool`, fees in USDC). For each guard it:

- finds every account registered with it. `guard.register` emits no event, so candidates come from the addresses in pool events and in the guard's `rescue` events, and each is confirmed by reading the guard's `Key::Account` entry with `getLedgerEntries`;
- health-checks each one with `guard.health` and rescues any under its trigger with the guard's suggested fee, through the account's rescue delegate (`Keeper.prepare` and `Keeper.submit` in `packages/core/src/rescuer.ts`);
- skips accounts whose owner paused protection, and any rescue whose fee is worth less than 1.5 times its network fee at the oracle's prices (the one rule in `packages/core/src/economics.ts`, shared with the demo keeper and the stress test);
- applies one demo-only rule: only while a demo run holds the demo oracle's lock (the web demo, `npm run demo` or a drill, each of which rescues its own loan as part of its story), it leaves that pool's loans under the trigger to the run, for at most 30 minutes. With the lock free, and always on the TestnetV2 pool, it rescues at once.

Stellar RPC keeps about 7 days of events (testnet's `getHealth` reports a `ledgerRetentionWindow` of 120,960 ledgers). `npm run keeper` (the one-off CLI) keeps what it found in `.keeper/state.json` (gitignored); `--once` does a single run.

## The service

`npm run keeper:service` runs that code as a service, the way both public keepers run it:

- it keeps its state in memory only. After a restart it rebuilds it from chain data, scanning events again from each guard's deploy ledger;
- every 2 minutes each keeper pays itself 1 stroop of XLM with the text memo `parachute: watching N`, N counted over both guards (a text memo holds at most 28 bytes). The badge on the demo page and on `/protect` reads each keeper's latest transactions from Horizon: green when both heartbeats are under 6 minutes old, amber when one is, red when neither is. It counts rescues from both guards' `rescue` events under the keeper named in each event;
- 5 minutes after it starts and then once a day it extends the ledger entries it depends on to the network's max TTL with `ExtendFootprintTTL`, restoring any archived one with `RestoreFootprint` first (`packages/core/src/ttl.ts`), and logs each entry's `live_until`. Our own and shared entries (both guards and delegates, their code, the oracles, the SACs, the pools, the demo backstop) are kept near the maximum; a watched account's instance and registration are extended once they are within 30 days of expiry, within a 5 XLM budget per pass ([SECURITY.md](../../SECURITY.md#keeping-entries-alive));
- it logs one JSON object per line, and exits non-zero on a fatal error (bad key, 60 failed runs in a row, 3 failed heartbeats in a row) so systemd restarts it.

## Drills

- **Failover** (2026-12-26, `drill-failover.sh`). Italy North was stopped and Malaysia West rescued a fresh protected loan 12 seconds after XLM dropped to $0.245, HF 1.0208 to 1.1500, fee 2.1953 PUSD ([fd6b3762](https://stellar.expert/explorer/testnet/tx/fd6b37623bdb164cb83771e41c58f93799651e721ef7acb5455d7ada8cf96a0b)). The reverse drill had Italy North rescue in 12 seconds ([248c64ce](https://stellar.expert/explorer/testnet/tx/248c64ce47d5bf2bae18d4acea9000252dff47613e477f07dc360a76aa110980)).
- **Both running** (2026-12-29, `npm run drill:keeper`). Italy North rescued a fresh protected loan 11 seconds after XLM dropped to $0.245, HF 1.0208 to 1.1500, fee 2.1953 PUSD ([21ed8571](https://stellar.expert/explorer/testnet/tx/21ed8571ac1ea954a918b261b3408e3c21d4e9e5d2c664b55b1a6b8628f76b2d)).

## Choices

- **No inbound ports.** The NSG has no allow rule, so only Azure's default rules apply, and they deny inbound traffic from the internet. cloud-init also disables sshd. The VM is managed only with `az vm run-command`, which needs no open port ("one of the only ways to troubleshoot and remediate a virtual machine that doesn't have the RDP or SSH port open", https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command). The SSH key Azure requires at creation is generated in a temporary directory and deleted.
- **A public IP, for outbound only.** In a virtual network made today, subnets are private by default and a VM needs an explicit outbound method; a Standard public IP on the NIC is one of them, and a NAT gateway is the one Microsoft recommends for most cases (https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access). For one VM the IP is far cheaper. The keeper needs outbound HTTPS to Stellar RPC and Horizon, GitHub, npm and nodejs.org, and Run Command needs outbound 443 to return its output.
- **The key.** It is never in cloud-init, the repo or any output. On Linux a managed run command sets its named parameters as environment variables for the script, and protected parameters are the field for "sensitive inputs to script such as passwords, keys etc." (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command-managed). systemd reads the root-only file and starts the keeper as the unprivileged `parachute` user.
- **Regions.** Azure for Students subscriptions carry the policy "Allowed resource deployment regions" (see `az policy assignment list`). This subscription allows norwayeast, indonesiacentral, austriaeast, malaysiawest and italynorth. `Standard_B1s` is offered in all five with no restriction (`az vm list-skus --size Standard_B1s`). Keeper 1 is in italynorth, which had the lowest list prices on 2026-12-24. Keeper 2 is in malaysiawest, in another part of the world, so one regional outage stops only one keeper; on 2026-12-26 its B1s list price was $0.0119 an hour, the lowest of the five with indonesiacentral.
- **Two keepers, two keys.** A shared key would make the two race for one account's sequence number, and one leaked key would stop both. With a key each, a rescue's event names the keeper that landed it (the "rescue" event's third topic), so the badge counts each keeper's rescues separately.
- **Alerts.** `parachute-alerts` (`keeper/src/alerts-service.ts`) runs on keeper 1 only, so no alert is sent twice; it reads both guards' rescue events, so it alerts whichever keeper rescued. It long-polls Telegram's `getUpdates`, so it needs no inbound port either. It runs as root so the token (`/etc/parachute/alerts.env`) and the subscriptions (`/var/lib/parachute-alerts`, 0700, files 0600) can be root-only, but with no capabilities (`CapabilityBoundingSet=` empty), a read-only file system apart from that directory, and `MemoryMax=250M`.
- **Restarts.** `Restart=always`. The service keeps its state in memory and rebuilds it from chain data, so a restart costs one rescan of the guard's events.

## Cost

Azure for Students: "$100 credit to use on Azure services within 12 months", "No credit card required", and "750 hours each of B1s ... burstable VMs" free for 12 months (https://azure.microsoft.com/en-us/free/students/). 750 hours a month cover one B1s running all month (730 hours), so with two keepers about 710 VM hours a month are billed. When charges use up the spending limit, "your Azure virtual machines are stopped and de-allocated" (https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit). Nothing is billed to a card.

List prices from the Azure Retail Prices API (https://prices.azure.com/api/retail/prices), for a 730-hour month (italynorth read 2026-12-24, malaysiawest 2026-12-26):

| Resource | Keeper 1, italynorth | Keeper 2, malaysiawest |
|---|---|---|
| `Standard_B1s` VM | $0.012 an hour; $0 within the 750 free hours | $0.0119 an hour; about $8.45 for the 710 hours past the free 750 (at most $8.69 if all of its hours are billed) |
| Standard static IPv4 public IP | $0.005 an hour, $3.65 | $0.005 an hour, $3.65 |
| OS disk, Standard SSD 30 GiB (billed as E4, 32 GiB) | $2.40, plus $0.002 per 10,000 operations: about $2.50 | the same, about $2.50 |
| Data out | $0 for the first 100 GB a month, then $0.087 a GB | $0 for the first 100 GB a month, then $0.11 a GB |
| **Expected a month** | **about $6.15** | **about $14.60** |

Both keepers: **about $21 a month from the $100 credit**, so the credit covers about 4.7 months of both, against 16 for keeper 1 alone. Data out is measured, not guessed: Azure Monitor's "Network Out Total" for keeper 1 was 0.83 GB on 2026-12-25, its first full day (`az monitor metrics list --metric "Network Out Total" --interval P1D`), so about 25 GB a month per keeper and 50 GB for both, inside the 100 GB that the price list bills at $0. Checked on 2026-12-24 for free amounts of managed disks (such as P6 64 GiB SSD) and public IP hours: the Students page lists only the B1s hours among compute and network items, the free services page's list does not render outside the portal, and Microsoft documents no CLI or API for the portal's Free services blade (https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/check-free-service-usage). So these rows assume no free disk or IP, and use the cheapest disk that fits. The portal's Free services blade and Cost analysis show the real meters. To stop keeper 2's charges: `KEEPER=2 deploy/azure/teardown.sh`.
