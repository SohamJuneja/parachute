# Keepers

From the [README](../README.md#run-your-own-keeper).

## Run your own keeper

The guard pays whichever keeper lands a rescue first, from the rescued account's own reserve, and only when its own health check says the loan is under its trigger. A keeper needs no permission and no registration, only a funded key. Today we run two public keepers, but nothing makes them special: if both stop, every protected loan can still be rescued by anyone running the same code.

```sh
npm ci
stellar keys generate my-keeper --network testnet --fund   # any funded testnet key will do
KEEPER_SECRET=$(stellar keys secret my-keeper) npm run keeper -- --watch
```

On every new ledger it checks every account registered with both guards in `deployments/testnet.json` (the demo pool's and Blend's TestnetV2 pool's) and rescues any under its trigger, skipping paused accounts and rescues whose fee would not cover 1.5 times the network fee. How it finds accounts, the one demo-only rule and where it keeps state: [deploy/azure/README.md](../deploy/azure/README.md#what-a-keeper-does).

## The public keepers

We run two, `npm run keeper:service` on two Azure for Students `Standard_B1s` VMs in italynorth and malaysiawest, each with its own key, which reaches its VM only through `az vm run-command`, into a root-only file. No inbound ports are open. Both watch every loan; the first rescue to land wins, and the guard refuses the other's. In the failover drill each was stopped in turn and the other rescued a fresh loan 12 seconds after the price drop. The service's heartbeat, daily TTL pass, logs and restarts, the drill transactions, the scripts and the cost (about $21 a month from the student credit) are in [deploy/azure/README.md](../deploy/azure/README.md). [keeper-worker/](../keeper-worker/README.md) is an optional Cloudflare Workers alternative with a one-minute cron; it is not deployed.
