# Parachute

![A live run on testnet, sped up: XLM crashes, a keeper rescues the protected loan, a liquidation auction opens on the unprotected one, and the result banner compares them](docs/demo.gif)

**Blend liquidates you at the bottom. Parachute repays a little, early, from your own reserve. Anyone can pull the cord, but only when the chain says you are falling.**

Live demo: https://sohamjuneja.github.io/parachute/ (no wallet, no setup, about 2.5 minutes)
Protect a loan of your own: https://sohamjuneja.github.io/parachute/protect/

Built for Stellar Hacks: Full Orbit. Testnet only, test money only, not audited.

---

## The problem

When a Blend loan's health factor drops below 1.0, anyone can open a liquidation auction on it. The auction sells your collateral at a discount that grows every ledger until a liquidator decides it is worth taking. You lose the discount, and you are forced to sell at the bottom of the move.

This is not rare. We pulled every user-liquidation auction ever filled on Blend v2 mainnet from Stellar's public Hubble dataset:

| | All fills | Feb 2026 crash window |
|---|---|---|
| Liquidation fills | 449 fills from 331 auctions in 6 pools (13 pools scanned), May 2025 to Dec 2026 | 53 |
| Median ledgers a liquidator waited (k) | 182 | 218 |
| Filled at the full discount or later (k >= 200) | 19.2% | 62.3% |
| Median borrower discount, % of the debt repaid | 2.9% (excluding the crash window) | 7.9% |

Liquidators wait until an auction pays, and in a crash they wait longer. Liquidation is most expensive exactly when markets fall. Method, queries, caveats and the raw CSV are in [research/](research/README.md). The short version of the caveats: the discount is computed for the 243 fills whose auction incentive we could reconstruct, it assumes prices did not move between auction start and fill, and the February window overlaps the YieldBlox exploit.

## What Parachute does

You keep a small reserve of the debt asset next to your loan. You pick three numbers: a trigger (say HF 1.05), a target (say 1.15) and a cap per rescue.

When your health factor falls below the trigger, **any keeper** can call `rescue`. The contract checks the chain itself, repays just enough of your debt from your reserve to bring you back to the target, and pays the keeper a small fee. If the keeper tries anything else, the transaction fails.

Nobody gets your keys. Nobody has to be trusted to stay online. If one keeper is asleep, another one gets paid.

## What it looks like

The demo opens two identical Blend loans: 10,000 XLM of collateral, 1,710 PUSD borrowed, 400 PUSD kept as a reserve. One has a Parachute. Then XLM falls from $0.30 to $0.245, then $0.225, then recovers to $0.30.

From our recorded full run on the current deployment (2026-12-23):

| | Protected | Unprotected |
|---|---|---|
| What happened | Rescued at HF 1.02, back to 1.15 | Liquidation auction, filled at k = 176 |
| XLM still held after the recovery | 10,000 | 5,181 |
| Equity change after XLM recovers to $0.30 | **-$2.20** | **-$368.44** |

The protected loan paid a 2.20 PUSD fee. The unprotected one lost almost half its collateral at the bottom of the move. Transactions: rescue [4a9a4a6a](https://stellar.expert/explorer/testnet/tx/4a9a4a6ab651dd6df883663d8368668c087186ded4163addcd71b67eccceec3e), auction [64b71f6d](https://stellar.expert/explorer/testnet/tx/64b71f6df73c3490104626fcbdbfe9f8490966b4534c55c834c15c74e6c7ddc1), fill [8ba9880d](https://stellar.expert/explorer/testnet/tx/8ba9880d2e796c290b8b8b080a7e818fe10e2f92ba7bd3f67d2c7b3a0c540072).

The stress test on the page answers "what will this do for me" with exact math, not estimates. For the demo loan, Parachute's first rescue fires at XLM $0.2520, the reserve covers three rescues, and Blend can only liquidate the loan below $0.1840. Without Parachute that line is $0.2400. The protected loan survives a 38.7% fall from $0.30 instead of 20%.

## How it works

Three contracts, plus the Blend v2.0.0 pool, unmodified.

**1. Your account** ([contracts/account](contracts/account)). A small contract account that holds your Blend position and your reserve. You sign everything with a normal wallet (Varial or anything Stellar Wallets Kit supports): the account stores your wallet's address and calls `owner.require_auth_for_args` inside `__check_auth`, so each action is one ordinary wallet approval. It has one extra signer, the rescue delegate, attached through Protocol 27 delegated authentication (CAP-71). You can pause protection at any time.

**2. The rescue delegate** ([contracts/rescue_delegate](contracts/rescue_delegate)). When a keeper's transaction asks your account to authorize something, the account forwards that check to the delegate. The delegate approves exactly two shapes and nothing else:

- `pool.submit(from = you, spender = you, to = you, [Repay of your debt asset])`, optionally with `DeleteLiquidationAuction` in the same submit, up to the amount the guard armed
- one transfer of the armed fee from you to the named keeper

Each approval is usable once and only in the ledger the guard armed it; in practice it is armed and used inside one rescue transaction. The `from == spender == to` check matters: if a hostile account tried to be the spender, Blend would demand both accounts' authorization, and the delegate refuses any context where they differ. There is a test for exactly that attack.

**3. The guard** ([contracts/guard](contracts/guard)). `rescue(account, keeper, amount, fee)` reads your positions and the pool's oracle on-chain, before the pool is on the call stack, and computes your health factor with a Rust mirror of Blend's own math. We checked it against Blend to the stroop: a borrow our mirror puts one stroop under HF 1.0000100 is exactly the borrow Blend rejects. The guard refuses unless:

- your HF is below your trigger
- the amount is positive, within your cap, within your reserve, and no more than 1% above what is needed to reach your target
- the fee is no more than the curve allows at your current HF

Then it arms the delegate, calls Blend, and checks the result. HF must end higher than it started, and must reach the trigger unless the rescue used everything it was allowed to use. Otherwise the whole thing reverts. Every rescue emits a `rescue` event with the amount, fee, HF before and after, and whether it cancelled an auction.

**The fee is a reverse Dutch auction.** It rises linearly from 25 bps of the amount at your trigger to 200 bps at Blend's HF floor. The first rational keeper rescues you as early as it pays to, and you pay a fraction of what a liquidation would take. Keepers name their own fee under the bound, so a keeper that bids lower survives a small price uptick between quote and inclusion. Competition pushes the price down for the borrower. Our keeper bids 90% of the bound and skips any rescue whose fee would not cover 1.5 times its network fee.

**A second chance during a live auction.** If an auction has already started, the guard repays and deletes the auction in one `submit`, as long as the loan ends above Blend's floor. Mainnet data says liquidators wait a median of 182 ledgers, about 15 minutes. Parachute can use that window. In our testnet drill the rescue landed at k = 51, took HF from 0.9375 to the target and cancelled the auction ([fd93f72f](https://stellar.expert/explorer/testnet/tx/fd93f72ff0a5139d479e4923502e71a84f201967f5cdb4dc58f71fe9a8ef3aeb)).

## Design choices

**Your account, not a vault.** The position never leaves the borrower's own contract account. The delegate can only approve a repay into it and a capped fee.

**Any keeper, paid.** There is no single bot to trust or keep alive. The fee curve pays strangers to rescue early.

**Real crash, real fill.** The demo moves a real on-chain oracle, and in our full run a real liquidator filled the twin on-chain. Nothing is simulated except the projection of that fill (in the browser and in `npm run demo`), and our full run checks it: at k = 176 the projection matched the real fill to the stroop.

## Who it is for

- **Blend borrowers** who do not want to watch a health factor at 3 a.m. and do not want to hand a bot their keys.
- **Wallets and apps that embed Blend.** A "protect this loan" toggle is a reserve, three numbers and one registration.
- **Keepers.** Anyone with a funded key can run `npm run keeper -- --watch` and earn the fee. Ours is one of many: it checks every ledger from a small Azure VM, and the badge on both pages shows its heartbeat ([keeper account](https://stellar.expert/explorer/testnet/account/GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD)). See [Run your own keeper](#run-your-own-keeper).

## How to run

Requirements: Node 22.18 or newer. No API keys, no wallet, no accounts. Everything uses fresh testnet keys funded by friendbot.

```
git clone https://github.com/SohamJuneja/parachute.git
cd parachute
npm ci
npm run demo
```

On Windows the same commands work in PowerShell, with one catch: Windows PowerShell's default execution policy is Restricted on Windows client computers ([Microsoft](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies)), so `npm` (which PowerShell resolves to npm's `npm.ps1` shim) stops with "running scripts is disabled on this system". Type `npm.cmd` in place of `npm` (`npm.cmd ci`, `npm.cmd run demo`, `npm.cmd test`), or allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. Command Prompt, Git Bash and WSL are not affected. Rust and the Stellar CLI are only needed to rebuild the contracts (`cargo test`, `npm run verify:wasm`), not for the demo or `npm test`.

`npm run demo` opens the two loans, crashes the price, lets a keeper rescue the protected one, opens a real auction on the other and prints both outcomes with a stellar.expert link for every transaction. A fresh clone has no `.keys/`, so the run makes five throwaway testnet keys (a price setter, two loan owners, a keeper and a liquidator) and friendbot funds them, as the web demo does. It takes about 3 minutes, plus up to about 200 seconds more if another run holds the oracle lock (see below). The unprotected fill is projected from the live auction with a mirror of Blend's auction math, because a real fill takes about 15 minutes of ledgers. `npm run demo:full` waits for a real liquidator to fill it (about 17 minutes) and writes [docs/evidence.json](docs/evidence.json).

| Command | What it does |
|---|---|
| `npm run demo` | The fast crash and recover story, about 3 minutes |
| `npm run demo:full` | Same, with a real liquidation fill, about 17 minutes |
| `npm run keeper -- --watch` | Run your own keeper against every protected loan, on both guards |
| `npm run keeper:service` | The same keeper as a service: JSON logs, a heartbeat memo, exits on fatal errors |
| `npm run drill:keeper` | Open a protected loan, drop the price, and check the public keeper rescues it |
| `npm run drill:auction` | Rescue a loan during a live liquidation auction |
| `npm run measure:rescue` | Simulate both rescue types and print resources against network limits |
| `npm run web:dev` | The web app locally |
| `npm run web:e2e:mobile` | Check both pages at 390 px for anything that overflows (after `npm run web:build`) |
| `npm run web:gif` | Record `docs/demo.gif` from a live run (needs ffmpeg) |
| `npm run setup:testnet -- --fresh` | Deploy the whole stack yourself: about 7 minutes on a fresh clone (about 4 of them on-chain) |
| `npm test`, `cargo test` | Unit, integration and property tests |
| `npm run verify:wasm` | Rebuild every contract and compare it with what is deployed |

The demo moves a shared oracle, so a run holds an on-chain lock on it for about 200 seconds. If someone else is mid-run, yours waits and then starts by itself.

## Run your own keeper

The guard pays whichever keeper lands a rescue first, from the rescued account's own reserve, and only when its own health check says the loan is under its trigger. A keeper needs no permission and no registration, only a funded key. The public keeper is one keeper among any number: if it stops, every protected loan can still be rescued by anyone running the same code.

```sh
npm ci
stellar keys generate my-keeper --network testnet --fund   # any funded testnet key will do
KEEPER_SECRET=$(stellar keys secret my-keeper) npm run keeper -- --watch
```

On every new ledger a run (`packages/core/src/keeper-run.ts`) covers both guards in `deployments/testnet.json`: the demo pool's and the one for Blend's own TestnetV2 pool (`blendTestnetPool`, fees in USDC). For each guard it:

- finds every account registered with it. `guard.register` emits no event, so candidates come from the addresses in pool events and in the guard's `rescue` events, and each is confirmed by reading the guard's `Key::Account` entry with `getLedgerEntries`;
- health-checks each one with `guard.health` and rescues any under its trigger with the guard's suggested fee, through the account's rescue delegate (`Keeper.prepare` and `Keeper.submit` in `packages/core/src/rescuer.ts`);
- skips accounts whose owner paused protection, and any rescue whose fee is worth less than 1.5 times its network fee at the oracle's prices (the one rule in `packages/core/src/economics.ts`, shared with the demo keeper and the stress test);
- applies one demo-only rule: only while a demo run holds the demo oracle's lock (the web demo, `npm run demo` or a drill, each of which rescues its own loan as part of its story), it leaves that pool's loans under the trigger to the run, for at most 30 minutes. With the lock free, and always on the TestnetV2 pool, it rescues at once.

Stellar RPC keeps about 7 days of events (testnet's `getHealth` reports a `ledgerRetentionWindow` of 120,960 ledgers). `npm run keeper` keeps what it found in `.keeper/state.json` (gitignored); `--once` does a single run.

### The public keeper

`npm run keeper:service` runs the same code as a service, the way the public keeper runs it:

- it keeps its state in memory only. After a restart it rebuilds it from chain data, scanning events again from each guard's deploy ledger;
- every 2 minutes it pays itself 1 stroop of XLM with the text memo `parachute: watching N`, N counted over both guards (a text memo holds at most 28 bytes). The badge on the demo page and on `/protect` reads the keeper's latest transaction from Horizon and turns red when the newest heartbeat is over 6 minutes old. Its rescue count and fees come from both guards' `rescue` events whose keeper topic is this keeper;
- it logs one JSON object per line, and exits non-zero on a fatal error (bad key, 60 failed runs in a row, 3 failed heartbeats in a row) so systemd restarts it.

It runs on an Azure for Students `Standard_B1s` VM with no inbound ports: [deploy/azure/](deploy/azure/README.md) has the scripts, from `create.sh` to `teardown.sh`. The key reaches the VM only through `az vm run-command` as a protected parameter, into a root-only file. In the drill on 2026-12-24 (`npm run drill:keeper`) it rescued a fresh protected loan 11 seconds after XLM dropped to $0.245, HF 1.0208 to 1.1500, fee 2.1953 PUSD ([49889b2d](https://stellar.expert/explorer/testnet/tx/49889b2dd294e9875bf5fad26bd669dd8d4bbf924c6f5e054e6dd97bc0a74a5c)). [keeper-worker/](keeper-worker/README.md) is an optional Cloudflare Workers alternative with a one-minute cron; it is not deployed and watches only the demo pool's guard.

## What is real and what is not

Real:
- Blend v2.0.0 contracts, unmodified, built from the official release wasm ([vendor/blend/SOURCES.md](vendor/blend/SOURCES.md) has the tag and hashes)
- every rescue, auction and fill is a testnet transaction you can open
- the mainnet liquidation data comes from Stellar's public Hubble dataset

Not real, on purpose:
- **The pool is our own deployment** of Blend's contracts on testnet, so the demo can crash a price. Parachute also rescued a loan on Blend's own TestnetV2 pool with the same contract code, from HF 1.0399 to 1.1500 ([8c0466ae](https://stellar.expert/explorer/testnet/tx/8c0466aeccd8fbf4c8b41166730258a4755717dba992c01ce44efe4a14ae3441)).
- **The oracle is a demo oracle** that anyone can move while they hold its lock. That is how the page crashes XLM.
- **PUSD stands in for USDC.** The backstop's LP token is a small mock.
- **Not audited.** One review by an AI agent, no human audit. Do not use this on mainnet as it is.

## Security notes

- **A keeper cannot steal.** The only things your account will authorize through the delegate are a repay of your own debt into your own position and one capped fee. A refund from an over-repay goes back to your account.
- **A keeper cannot act early.** The guard reads your HF on-chain before arming anything.
- **Manipulating the oracle to farm fees does not pay.** The guard is deployed with the pool's own oracle, and verify:wasm checks they match, deliberately: if Blend would treat that price as real, a rescue is the right response. A rescue only repays your own debt, and the fee is capped at 2% of the amount, far below the cost of moving a price.
- **Pause** stops every rescue until you resume.
- Error codes are listed in [packages/core/src/errors.ts](packages/core/src/errors.ts) and decoded by name everywhere.

Measured on testnet (simulation): a normal rescue uses about 16 million CPU instructions (4.0% of the limit) and 26 footprint entries. A rescue during an auction uses about 18.6 million (4.7%).

## Testnet deployment

Run `b09d84c2780d723c`, deployed 2026-12-23. Source: [deployments/testnet.json](deployments/testnet.json).

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard | [`CAXVJ5URKLOKV2YDJZ5XMEJNN7NE47GFZHJGXMJQHLSQ4EQH6TNISHCA`](https://stellar.expert/explorer/testnet/contract/CAXVJ5URKLOKV2YDJZ5XMEJNN7NE47GFZHJGXMJQHLSQ4EQH6TNISHCA) |
| rescue_delegate | Parachute rescue delegate | [`CCUGRKXOHNKSTWWD6WO6O4PCQFG5EF2M2CBWFGT5H6ZJ6TMYQLV72D32`](https://stellar.expert/explorer/testnet/contract/CCUGRKXOHNKSTWWD6WO6O4PCQFG5EF2M2CBWFGT5H6ZJ6TMYQLV72D32) |
| account | Parachute account, one per user | wasm `8b408f9d4d49e03de836a6f8ff5e97a95fc8cdac84f6afc92f11a785b85c43bf` |
| pool | Blend v2.0.0 pool | [`CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA`](https://stellar.expert/explorer/testnet/contract/CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA) |
| pool_factory | Blend v2.0.0 pool factory | [`CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW`](https://stellar.expert/explorer/testnet/contract/CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW) |
| backstop | Blend v2.0.0 backstop | [`CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4`](https://stellar.expert/explorer/testnet/contract/CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4) |
| demo_oracle | Demo SEP-40 oracle | [`CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ`](https://stellar.expert/explorer/testnet/contract/CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ) |
| mock_comet | Mock backstop LP token | [`CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N`](https://stellar.expert/explorer/testnet/contract/CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N) |
| PUSD | Test debt asset (SAC) | [`CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2`](https://stellar.expert/explorer/testnet/contract/CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2) |
| PBLND | Test BLND (SAC) | [`CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV`](https://stellar.expert/explorer/testnet/contract/CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV) |

On Blend's own TestnetV2 pool ([blend-utils testnet.contracts.json](https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/testnet.contracts.json)), a second guard and delegate built from the same code:

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard for TestnetV2 | [`CCA2T5HKAIUVBVW2ZX5VZGDPEHTO2VM3IZYQXRPMVTKHPZAMNIROKKNW`](https://stellar.expert/explorer/testnet/contract/CCA2T5HKAIUVBVW2ZX5VZGDPEHTO2VM3IZYQXRPMVTKHPZAMNIROKKNW) |
| rescue_delegate | Parachute rescue delegate for TestnetV2 | [`CBLPEYENQY4P2ATJLNH2TXVJ3MHUDTRBQJT2V6N5HWZDMZJM2FISGWOA`](https://stellar.expert/explorer/testnet/contract/CBLPEYENQY4P2ATJLNH2TXVJ3MHUDTRBQJT2V6N5HWZDMZJM2FISGWOA) |
| pool | Blend TestnetV2 pool | [`CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |

To check that the deployed code is this code: `npm run verify:wasm`.

## What comes next

- Support OpenZeppelin smart accounts and passkeys as a module, so any Stellar smart wallet can offer protection without our account contract
- A second rescue action: add collateral instead of repaying
- Rescue with no reserve: flash-borrow the debt asset, repay, withdraw collateral, swap and settle in one transaction ([Blend v2 flash loans](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/contract.rs#L484-L494))
- A keeper set with more than one operator, and fee data from real competition
- An audit, then mainnet

## Repository

| Path | What |
|---|---|
| `contracts/` | account, guard, rescue_delegate, and the demo oracle and comet mocks, in Rust |
| `packages/core/` | Health and auction math, the rescue builder, the keeper, shared by the CLI and the web app |
| `keeper/`, `scripts/` | CLI keeper, liquidator, setup and demo |
| `deploy/azure/` | The public keeper's VM: create, set the key, status, update, teardown |
| `keeper-worker/` | An optional Cloudflare Workers alternative for the keeper (not deployed) |
| `web/` | The web app (Vite and React) |
| `research/` | Blend mainnet liquidation data and how it was pulled |
| `vendor/blend/` | Blend v2.0.0 release wasm and sources |
| `deployments/`, `docs/` | Addresses, evidence and screenshots |

Built during Stellar Hacks: Full Orbit (December 2026) by Soham Juneja. Every line of Parachute's own code was written during the submission period, with Claude Code as a pair. Parachute's code is MIT. vendor/blend holds Script3's unmodified Blend v2.0.0 release wasm under its own license (see vendor/blend/SOURCES.md). Not affiliated with the Stellar Development Foundation or Script3.
