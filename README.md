# <img src="docs/logo.svg" alt="Parachute logo" width="96" height="96" align="absmiddle"> Parachute

[![Contracts](https://github.com/SohamJuneja/parachute/actions/workflows/contracts.yml/badge.svg)](https://github.com/SohamJuneja/parachute/actions/workflows/contracts.yml)
[![Web demo](https://github.com/SohamJuneja/parachute/actions/workflows/pages.yml/badge.svg)](https://github.com/SohamJuneja/parachute/actions/workflows/pages.yml)
[![Live demo](https://img.shields.io/badge/live%20demo-testnet-2ea44f)](https://sohamjuneja.github.io/parachute/)

![A live run on testnet, sped up: XLM crashes, a keeper rescues the protected loan and its canopy opens, while the unprotected loan hits the ground and a liquidation auction opens on it](docs/demo.gif)

**Liquidation hits at the bottom. Parachute repays a little, early, from your own reserve. Anyone can pull the cord, but only when the chain says you are falling.**

Built for Stellar Hacks: Full Orbit. Testnet only, test money only, not audited.

> **For judges**
>
> - **Video:** [youtu.be/h0JAV_tsDVY](https://youtu.be/h0JAV_tsDVY)
> - **Try it:** the [live demo](https://sohamjuneja.github.io/parachute/) (no wallet, about 2.5 minutes), [protect a loan of your own](https://sohamjuneja.github.io/parachute/protect/) with a testnet wallet, and [try to break it](https://sohamjuneja.github.io/parachute/break/): twenty-four attacks on the live contracts, Parachute accounts and OpenZeppelin smart accounts, simulated, so nothing is spent.
> - **Real:** Blend v2.1's own contracts, unmodified ([which Blend](#which-blend)); every rescue, auction and fill is a testnet transaction you can open; the mainnet numbers come from Stellar's public data. Parachute also rescued a loan on **Blend's own TestnetV2 pool**, HF 1.0399 to 1.1500 ([54d68981](https://stellar.expert/explorer/testnet/tx/54d68981626bf63ff1b69896e1c5c53b444b4b3bed5c970134b8ce323f8c09cb)).
> - **Mocked:** the demo pool is our own deployment of Blend's contracts, its oracle is a demo oracle we can crash, PUSD stands in for USDC, and the web demo projects the unprotected loan's fill instead of waiting 15 minutes for one (a full run did wait, see [below](#what-it-looks-like)).
> - **OpenZeppelin smart accounts:** a policy lets the same guard rescue an OpenZeppelin smart account, with no change to our contracts; /protect has an option for it. In `npm run drill:oz` a public keeper rescued one on the demo pool ([75c16d7e](https://stellar.expert/explorer/testnet/tx/75c16d7ed84a8512121dfe35ea278bcedbccc8469486766c976965fa8d35d55b)) and on Blend's TestnetV2 pool ([d1a4d99d](https://stellar.expert/explorer/testnet/tx/d1a4d99d298ac945d117aedca9e3a5f460a8a91099a5f50bd0df631c5d1c2c6c)), and the other keeper took over when the first was stopped ([4ed07fb0](https://stellar.expert/explorer/testnet/tx/4ed07fb0ee9deb9a76feb9bf14c411bba0a141c4b30e66f9cdd9e23f9f491422)); [how](#works-with-openzeppelin-smart-accounts).
> - **Run it:** `npm ci`, then `npm run demo` (about 2.5 minutes on testnet), `npm test` (about 15 seconds) and `cargo test` (about 7 minutes from a cold build). No keys or accounts needed.
> - **Read next:** [which Blend](#which-blend), [how this differs](#how-this-differs), [limits](#limits), [related work](#related-work), [built on Stellar's 2026 toolbox](#built-on-stellars-2026-toolbox), [what is real and what is not](#what-is-real-and-what-is-not), [how a rescue works](#how-it-works), [add Parachute to your app](#add-parachute-to-your-app), [move a loan you already have](#already-have-a-blend-loan), [SECURITY.md](SECURITY.md).

## Our figures

| What | Figure | Evidence |
|---|---|---|
| Public keeper rescue | 11 s after the price drop, both keepers running | [21ed8571](https://stellar.expert/explorer/testnet/tx/21ed8571ac1ea954a918b261b3408e3c21d4e9e5d2c664b55b1a6b8628f76b2d), [deploy/azure/README.md](deploy/azure/README.md#L60) |
| Rescue CPU | about 16 million instructions, 4.0% of the limit (18.7 million, 4.7%, during an auction) | [scripts/measure-rescue.ts](scripts/measure-rescue.ts), [SECURITY.md](SECURITY.md#resource-use) |
| Demo | about 2.5 minutes, from `npm run demo` or the [live demo](https://sohamjuneja.github.io/parachute/) | [AGENTS.md](AGENTS.md#commands) |
| Attacks refused | 24 of 24, each with the error we expected | [/break](https://sohamjuneja.github.io/parachute/break/), [screenshot](docs/screenshot-break.png) |
| Tests | 112 Rust tests (`cargo test`, four of them property tests with 256 cases each) and 152 TypeScript tests (`npm test`), counted 2026-12-31 | [contracts/guard/tests/](contracts/guard/tests), [packages/core/src/](packages/core/src) |
| Public keepers | 2, in two Azure regions (Italy North and Malaysia West) | [deploy/azure/README.md](deploy/azure/README.md) |
| Alert delivery | Telegram had the alert 2 s after the rescue ledger closed | [03cf1b1f](https://stellar.expert/explorer/testnet/tx/03cf1b1fdb10fe994cf7b4f84a80d83b50a21d84158b2ded569d90562f31ae96), [Alerts](#alerts) |

## Which Blend

- **Blend v2.1, byte for byte.** Our testnet pool, backstop and factory run the same three wasm files as Blend's mainnet v2.1 deployment (factory [`CACUXRNB`](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL), pool "Fixed v2.1" [`CBAKAZUE`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO), backstop [`CCS4AZ5O`](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ)) and as Blend's own testnet ([blend-utils testnet.contracts.json](https://github.com/blend-capital/blend-utils/blob/3e719416/testnet.contracts.json), pool TestnetV2): pool `a41fc53d`, backstop `c1f4502a`, factory `31328050`. Blend publishes that code in [blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) under the tag `v2.0.0` ([vendor/blend/SOURCES.md](vendor/blend/SOURCES.md), [vendor/blend-v2.1/SOURCES.md](vendor/blend-v2.1/SOURCES.md)).
- **Not the old v2 deployment.** The older v2 deployment (backstop [`CAQQR5SW`](https://stellar.expert/explorer/public/contract/CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7), factory [`CDSYOAVX`](https://stellar.expert/explorer/public/contract/CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU)) runs those same three files, fetched from mainnet on 2026-12-29. So v2.1 is the same code with new instances, not new code. The old deployment is the one that took the February 2026 YieldBlox loss, and it is closed: on 2026-12-29 all 12 pools its factory lists were on ice, frozen or never activated (status 2 to 6; Blend refuses new borrowing at any status above 1, [pool.rs:75-82](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/pool/pool.rs#L75-L82)). Its backstop reports 0 BLND and 0 USDC behind both FixedV2 and YieldBloxV2, below the threshold a pool needs to stay active ([status.rs](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/pool/status.rs#L43-L49)). The one pool open for borrowing is v2.1's "Fixed v2.1" (status 0).
- **Why the oracle matters.** The YieldBlox loss came from how that pool priced its collateral: the attacker pushed up the market price of USTRY, the pool's oracle passed it on, and the pool lent against it ([Rekt](https://lumenloop.com/news/yieldblox-rekt), [Blockaid](https://www.blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack)); the DAO then froze the pool ([proposal 40](https://lumenloop.com/governance/freeze-yieldblox-pool)). That is why the guard prices with the pool's own oracle, read on-chain from `get_config()`, and why the pool's choice of oracle is the borrower's real risk: Parachute sees the same price the pool sees, and warns you when that price leaves the market ([Oracle check](#oracle-check)).

## What is real and what is not

**Real:** Blend v2.1 contracts, unmodified (the release wasm Blend publishes under the tag `v2.0.0`, the same bytes Blend's mainnet v2.1 deployment runs; [vendor/blend/SOURCES.md](vendor/blend/SOURCES.md) has the tag and hashes). Every rescue, auction and fill is a testnet transaction you can open, and the mainnet liquidation data comes from Stellar's public Hubble dataset.

**Not real, on purpose:**
- **The pool is our own deployment** of Blend's contracts on testnet, so the demo can crash a price. Parachute also rescued a loan on Blend's own TestnetV2 pool with the same contract code, from HF 1.0399 to 1.1500 ([54d68981](https://stellar.expert/explorer/testnet/tx/54d68981626bf63ff1b69896e1c5c53b444b4b3bed5c970134b8ce323f8c09cb)).
- **The oracle is a demo oracle** that anyone can move while they hold its lock. That is how the page crashes XLM.
- **PUSD stands in for USDC.** The backstop's LP token is a small mock.
- **The unprotected loan's fill is projected** in the web demo and in `npm run demo`, from Blend's own auction math on the live auction. `npm run demo:full` waits for a real liquidator instead.
- **Not audited.** Three review rounds, none of them a human audit ([SECURITY.md](SECURITY.md)). Do not use this on mainnet as it is.

## Limits

What is unfinished or mocked, in one place. [SECURITY.md](SECURITY.md) has the detail, including where we stand against SDF's DeFi security standards, item by item.

- **Testnet only.** Nothing is deployed on mainnet, and we did not spend on it; the mainnet numbers come from a dry run ([Mainnet readiness](#mainnet-readiness)).
- **Not audited.** Three review rounds, none of them a human audit, and no bug bounty ([SECURITY.md](SECURITY.md#what-was-reviewed-and-what-changed)).
- **The demo oracle is ours and can be moved.** Anyone holding its lock can set the demo pool's prices, which is how the demo crashes XLM, and an attacker rotating keys can hold that lock ([SECURITY.md](SECURITY.md#the-demo-oracle-testnet-only)). Blend's own TestnetV2 pool uses its own oracle, and we rescued a loan there too.
- **PUSD stands in for USDC** on the demo pool, and its backstop's LP token is a small mock.
- **One operator's keepers today.** Anyone may run a keeper, but the two public ones are both ours. If both stop, loans are not rescued until someone runs one (`npm run keeper`), and the daily TTL upkeep waits too ([SECURITY.md](SECURITY.md#keeping-entries-alive)).
- **Smart Account Kit is not audited.** The hackathon's [Resources tab](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources) notes that the smart-account client kits have not completed a public audit, so a Smart Account Kit path belongs on testnet or at small value.
- **A rescue can only repay.** It needs a reserve set aside beforehand; it cannot add collateral or swap, and the cap is per rescue, so a long fall can use up the reserve ([SECURITY.md](SECURITY.md#the-rules-a-rescue-cannot-break)).
- **The unprotected loan's fill is projected** in the web demo and `npm run demo`; `npm run demo:full` waits for a real liquidator.

## Words used here

- **HF (health factor):** Blend's measure of a loan's safety, your collateral's value times its collateral factor divided by your debt's value grossed up by its liability factor. Below 1.0 anyone can start liquidating you.
- **Keeper:** anyone who sends the rescue transaction. They need no permission, only a funded key, and the contract pays them a fee from your reserve.
- **Reserve:** some of the debt asset kept in your Parachute account next to the loan, so a rescue has something to repay with.
- **k:** how many ledgers (about 5 seconds each) a Blend liquidation auction has been running. The liquidator's share of your collateral grows by 0.5% per ledger until k = 200.
- **PUSD:** our test stablecoin on testnet, standing in for USDC.
- **CAP-71:** the Stellar protocol change, live since protocol 27, that lets a contract account hand an authorization check to another contract ([Authentication delegation and address-bound Soroban credentials](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)). It is how the rescue delegate can approve a rescue without your keys.
- **Reverse Dutch auction:** a price that gets better for the taker as time passes. Here the keeper's fee bound rises as your HF falls, so the first keeper willing to work for a small fee rescues you early.

## The problem

**Blend's auctions protect lenders. Parachute protects borrowers.**

**$23.8M of open debt on Blend's live pool today: that is what Parachute can protect.** On 2026-12-28, Blend's live pool Fixed v2.1 held $23.8M of open debt ([research/live-risk.md](research/live-risk.md)). In the 7 days before, liquidations still hit 2 borrowers, and Blend's mainnet pools have had 449 liquidation fills since May 2025 ([research/README.md](research/README.md)).

Every lending market has to close a loan before its collateral stops covering its debt, or the lenders lose money. On Blend, as on most lending markets, that is a liquidation: when a loan's health factor drops below 1.0, anyone can open an auction on it, and the auction offers its collateral at a discount that grows every ledger until a liquidator decides it is worth taking. The discount is what pays liquidators to step in, and it keeps the pool whole. For the borrower it is the cost: you lose the discount, and you are forced to sell at the bottom of the move.

Take the February 2026 crash. On Blend's mainnet pools, 19 liquidation fills from that window that we could price lost borrowers **$25,562** to the auction discount. A Parachute rescue of the same debt at the default trigger would have charged **$601** in fees (25 bps), about 42 times less. Even at the 200 bps maximum fee it is $4,809.

| 243 priced fills, USD | Lost to the discount | Rescue fee at trigger 1.05 (25 bps) | At the 200 bps maximum |
|---|---|---|---|
| Feb 2026 window (19 fills) | $25,562 | $601 | $4,809 |
| All fills, May 2025 to Dec 2026 | $35,180 | $1,021 | $8,165 |
| Median per fill | $0.72 | $0.08 | $0.61 |

To be straight about it: losses are concentrated. Five fills carry 72.5% of the total, and the median fill lost less than a dollar. This is a what-if, not a claim about what happened: it assumes every borrower had kept a reserve in a Parachute account and a keeper was live, and the dollar amounts are lower bounds. We priced the fills with free daily prices (Kraken and the SDEX through Horizon). Method and caveats: [research/backtest.md](research/backtest.md), rerun with `npm run backtest`.

Where the fills come from: every user-liquidation auction ever filled on Blend's mainnet pools (the v2 and v2.1 deployments), from Stellar's public Hubble dataset: 449 fills from 331 auctions in 6 pools (13 scanned), May 2025 to Dec 2026, 53 of them in the February crash window. Liquidators waited a median of 182 ledgers (k) before filling, 218 in the crash; 19.2% of all fills came at the full discount or later (k >= 200), and 62.3% in the crash. The median borrower discount was 2.9% of the debt repaid outside the crash and 7.9% in it. Liquidation is most expensive exactly when markets fall. Method, queries, caveats and the raw CSV are in [research/](research/README.md). The short version of the caveats: the discount is computed for the 243 fills whose auction incentive we could reconstruct, it assumes prices did not move between auction start and fill, and the February window overlaps the YieldBlox exploit.

## What Parachute does

You keep a small reserve of the debt asset next to your loan. You pick three numbers: a trigger (say HF 1.05), a target (say 1.15) and a cap per rescue.

When your health factor falls below the trigger, **any keeper** can call `rescue`. The contract checks the chain itself, repays just enough of your debt from your reserve to bring you back to the target, and pays the keeper a small fee. If the keeper tries anything else, the transaction fails.

Nobody gets your keys. Anyone can run a keeper, and the fee goes to whoever lands the rescue first; today we run two, in different Azure regions, described [below](#the-public-keepers). If both stop, anyone can run the same code and get paid.

**Why a reserve instead of repaying now.** You could repay part of the loan today and sleep better, but then you carry a smaller loan all the time, crash or no crash. With a reserve you keep your loan size and only deleverage when the market forces it. The reserve can be borrowed from the same loan (the demo borrows 1,710 PUSD and keeps 400 of it as the reserve), so while nothing happens it costs only the interest on that part. Against a liquidation discount of several percent (a median of 2.9% of the debt repaid on mainnet, 7.9% in the February crash), that is cheap insurance.

## How this differs

There are three ways to protect a loan without watching it yourself, and each gives something up:

- **A bot with your key and a policy.** It can do whatever the policy allows, such as add collateral or swap, but you trust whoever runs it to keep a key that can do more than the policy and to keep the bot online.
- **A vault that takes custody.** It runs the position for you, but the loan is no longer yours: you hold a share of the vault, take on its contract and operator risk, and pay its fees.
- **Parachute: a paid keeper on your own account.** The loan stays in your account and nobody gets your key. Anyone can rescue it, but the contracts allow only a repay of your own debt from your reserve and one capped fee, and only when the guard reads your HF under your trigger on-chain. In exchange you keep a reserve next to the loan, a rescue can only repay (no new collateral, no swaps), and someone has to run a keeper; today that is our two.

## Related work

**On Ethereum**, automated loan protection has been around for years. What differs is who holds the position and who may act on it.

- **DeFi Saver.** Its Liquidation Protection repays debt when a position falls to a ratio the user sets, back up to the user's target ([liquidation protection](https://help.defisaver.com/automations/liquidation-protection)). The position has to sit in a DeFi Saver Smart Wallet, except for some EOA strategies on Aave v3, Compound v3 and Spark ([requirements](https://help.defisaver.com/automations/requirements-for-using-automation)), and moving an Aave position there cannot be undone without closing it ([Aave automation](https://help.defisaver.com/protocols/aave-v3/how-does-aave-automation-work)). DeFi Saver's automation bots check every automated position once a minute ([when transactions are made](https://help.defisaver.com/automations/when-are-automation-transactions-made)). Its contracts check the trigger and the user's thresholds on-chain: a transaction fails if the trigger is not met, and it has to reach the target ratio by its end ([risks](https://help.defisaver.com/automations/are-there-risks-when-using-automation), [how it works](https://help.defisaver.com/features/automation/how-does-automation-work)). It charges 0.05% of each automated adjustment, plus swap fees when it swaps, and takes gas from the position ([fees](https://help.defisaver.com/automations/fees)).
- **Instadapp.** Protection Automation works on an Instadapp DeFi Smart Account (DSA). Turning it on adds the automation as an authority on the DSA ([protection automation](https://guides.instadapp.io/features/protection-automation)), and an authority has full access to the account ([authority](https://guides.instadapp.io/managing-assets/authority)). It repays from any available collateral and charges 0.3% to 0.4% per automation event, paid from collateral. That page limits it to Aave v3 on Polygon and Avalanche, and does not say who runs the automation.
- **Aave.** We found no Aave-run automatic protection for v3 borrowers in Aave's docs. Aave v4's position managers list automated liquidation protection as a use case, but a manager has to be registered with a spoke through governance ([position managers](https://aave.com/docs/aave-v4/positions/managers)). Repay with Supply lets borrowers repay debt from their own collateral with an order they place themselves ([repay with supply](https://aave.com/docs/aave-v4/positions/swaps/repay)). Umbrella covers bad debt in Aave v3 pools, not individual borrowers ([Umbrella](https://aave.com/docs/aave-v3/umbrella)).

**What Parachute does differently.** Like DeFi Saver, it checks the trigger on-chain. Unlike all three, the loan stays in your own account and nothing gets broad authority over it: the rescue delegate approves only a repay of your own debt and one capped fee ([how it works](#how-it-works)). Any keeper may rescue, not only ours, and you can run your own (`npm run keeper`). The costs: a rescue can only repay from a reserve you set aside beforehand (it never sells collateral), its fee can reach 2% of the repay, well above DeFi Saver's 0.05%, and in practice today's keepers are our two.

**On Stellar**, we searched every project file in the [Stellar Ecosystem DB](https://github.com/lumenloop/stellar-ecosystem-db) (commit [`a71114b`](https://github.com/lumenloop/stellar-ecosystem-db/tree/a71114b45f78a048ccf3108a00fb432a1a0647f1), 2026-12-30, 1,016 projects) for liquidat, health factor, deleverag, stop loss, keeper, auto-repay and self-repay. Nine entries match, and none describes protection for Blend borrowers. The closest is **Koul**: it automates DeFi positions from the user's own smart account, with rules stored in Soroban contracts and a keeper that triggers the checks, for lending on XOXNO; it is live on testnet ([koul.yaml](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/koul.yaml)). Its entry does not say who runs the keeper or what the rules may do, so we cannot compare it further. The other eight:

- Nectar Network funds keepers that fill liquidation auctions, the liquidator's side ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/nectar-network.yaml)).
- Pluto Loans made self-repaying loans and is listed as shut down ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/pluto-loans.yaml)).
- Turbolong shows liquidation risk while it opens leveraged positions on Blend ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/turbolong.yaml)).
- Stellar Oracle Shield scores an oracle's health before a protocol acts on it, liquidations included ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/stellar-oracle-shield.yaml)).
- Lucent's stability pool absorbs liquidations ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/lucent.yaml)).
- Octarine offers itself to lending markets as a fallback liquidator ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/octarine.yaml)).
- Noether has stop-loss orders on perpetual futures ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/noether.yaml)).
- Skeeper is a general keeper platform for Soroban ([entry](https://github.com/lumenloop/stellar-ecosystem-db/blob/a71114b45f78a048ccf3108a00fb432a1a0647f1/projects/skeeper.yaml)).

## What it looks like

The demo opens two identical Blend loans: 10,000 XLM of collateral, 1,710 PUSD borrowed, 400 PUSD kept as a reserve. One has a Parachute. Then XLM falls from $0.30 to $0.245, then $0.225, then recovers to $0.30.

From our recorded full run on the current deployment (2026-12-24):

| | Protected | Unprotected |
|---|---|---|
| What happened | Rescued at HF 1.02, back to 1.15 | Liquidation auction, filled at k = 176 |
| XLM still held after the recovery | 10,000 | 5,181 |
| Equity change after XLM recovers to $0.30 | **-$2.20** | **-$368.44** |

The protected loan paid a 2.20 PUSD fee. The unprotected one lost almost half its collateral at the bottom of the move. Transactions: rescue [aa8ca12b](https://stellar.expert/explorer/testnet/tx/aa8ca12ba91f5ffafbe26745bd1869356def571c9dba7d4c19ae0395dd02349b), auction [4ffbce6d](https://stellar.expert/explorer/testnet/tx/4ffbce6d0d824516bb32df1e145e4d0f2996184f73432fc69d45df121108a2e1), fill [64625a3e](https://stellar.expert/explorer/testnet/tx/64625a3e1d07d3357126fd8c43d97ed57c25c50ec2e35546d541931bd011d10b).

**Real crash, real fill.** The demo moves a real on-chain oracle, and in our full run a real liquidator filled the twin on-chain. Nothing is simulated except the projection of that fill (in the browser and in `npm run demo`), and our full run checks it: at k = 176 the projection is 88% of the 5,476.2760000 XLM lot, 4,819.1228800 XLM, and the real fill ([64625a3e](https://stellar.expert/explorer/testnet/tx/64625a3e1d07d3357126fd8c43d97ed57c25c50ec2e35546d541931bd011d10b)) took exactly that, leaving the twin the 5,180.8771200 XLM recorded in [docs/evidence.json](docs/evidence.json) (`cards.twin.xlmHeld`). The projection code is [packages/core/src/auction.ts](packages/core/src/auction.ts).

The stress test on the page answers "what will this do for me" with exact math, not estimates. For the demo loan, Parachute's first rescue fires at XLM $0.2520, the reserve covers three rescues, and Blend can only liquidate the loan below $0.1840. Without Parachute that line is $0.2400. The protected loan survives a 38.7% fall from $0.30 instead of 20%. These numbers come from `stressTest` in [packages/core/src/stress.ts](packages/core/src/stress.ts); [stress.test.ts](packages/core/src/stress.test.ts#L13-L40) asserts them in `npm test`, and [rescue_auth.rs:766](contracts/guard/tests/rescue_auth.rs#L766) replays them against the real guard and Blend in `cargo test`, where Blend refuses a liquidation at $0.1839857 and accepts one at $0.1839856.

## How it works

Three contracts, plus the Blend v2.1 pool, unmodified. One rescue, in order:

```mermaid
sequenceDiagram
    participant Keeper
    participant Guard
    participant Pool as Blend pool
    participant Oracle as Pool oracle
    participant Account as Your account
    participant Delegate as Rescue delegate
    Keeper->>Guard: rescue(account, keeper, amount, fee)
    Guard->>Pool: read your positions
    Guard->>Oracle: read prices
    Note over Guard: HF under your trigger, amount and fee within bounds
    Guard->>Delegate: arm(account, amount, fee, keeper)
    Guard->>Pool: submit a Repay, from, spender and to all your account
    Pool->>Account: require_auth runs check_auth
    Account->>Delegate: delegated check, CAP-71
    Delegate-->>Account: approve the repay that was armed
    Pool-->>Guard: done
    Guard->>Pool: read your positions again
    Note over Guard: post-check, HF went up and reached the trigger or used the max
    Guard->>Account: fee transfer to the keeper, also approved by the delegate
    Note over Guard: emit the rescue event, or revert everything
```

**1. Your account** ([contracts/account](contracts/account)). A small contract account that holds your Blend position and your reserve. You sign everything with a normal wallet (Varial or anything Stellar Wallets Kit supports): the account stores your wallet's address and calls `owner.require_auth_for_args` inside `__check_auth`, so each action is one ordinary wallet approval. It has one extra signer, the rescue delegate, attached through Protocol 27 delegated authentication (CAP-71). You can pause protection at any time.

**2. The rescue delegate** ([contracts/rescue_delegate](contracts/rescue_delegate)). When a keeper's transaction asks your account to authorize something, the account forwards that check to the delegate. The delegate approves exactly two shapes and nothing else:

- `pool.submit(from = you, spender = you, to = you, [Repay of your debt asset])`, optionally with `DeleteLiquidationAuction` in the same submit, up to the amount the guard armed
- one transfer of the armed fee from you to the named keeper

Each approval is usable once and only in the ledger the guard armed it; in practice it is armed and used inside one rescue transaction. The `from == spender == to` check matters: if a hostile account tried to be the spender, Blend would demand both accounts' authorization, and the delegate refuses any context where they differ. There is a test for exactly that attack ([rescue_auth.rs:309-338](contracts/guard/tests/rescue_auth.rs#L309-L338)).

**3. The guard** ([contracts/guard](contracts/guard)). `rescue(account, keeper, amount, fee)` reads your positions and the pool's oracle on-chain, before the pool is on the call stack, and computes your health factor with a Rust mirror of Blend's own math. We checked it against Blend to the stroop: a borrow our mirror puts one stroop under HF 1.0000100 is exactly the borrow Blend rejects ([blend_spike.rs:294-316](contracts/guard/tests/blend_spike.rs#L294-L316)). The guard refuses unless:

- your HF is below your trigger
- the amount is positive, within your cap, within your reserve, and no more than 1% above what is needed to reach your target
- the fee is no more than the curve allows at your current HF, charged on the smaller of the amount and your debt

Then it arms the delegate, calls Blend, and checks the result. HF must end higher than it started, and must reach the trigger unless the rescue used everything it was allowed to use (to within 0.1%, see [SECURITY.md](SECURITY.md)). Otherwise the whole thing reverts. Every rescue emits a `rescue` event with the amount, fee, HF before and after, and whether it cancelled an auction.

**The fee is a reverse Dutch auction.** It rises linearly from 25 bps of the amount at your trigger to 200 bps at Blend's HF floor. The first rational keeper rescues you as early as it pays to, and you pay a fraction of what a liquidation would take. Keepers name their own fee under the bound, so a keeper that bids lower survives a small price uptick between quote and inclusion. With more than one keeper running, the lower bid tends to land first; today we run two, but they run the same code and bid the same way, so price competition needs keepers run by others. Our keepers bid 90% of the bound and skip any rescue whose fee would not cover 1.5 times their network fee.

**A second chance during a live auction.** If an auction has already started, the guard repays and deletes the auction in one `submit`, as long as the loan ends above Blend's floor. Mainnet data says liquidators wait a median of 182 ledgers, about 15 minutes. Parachute can use that window. In our testnet drill the rescue landed at k = 51, took HF from 0.9375 to the target and cancelled the auction ([e9037900](https://stellar.expert/explorer/testnet/tx/e9037900a6ebe9ce8355883e81c2e897fb14ecc17e242064201d5848ee78e372)).

## Try to break it

[Try to break it](https://sohamjuneja.github.io/parachute/break/) runs twenty-four attacks against the deployed testnet contracts: twelve on Parachute accounts and twelve on OpenZeppelin smart accounts protected through the Parachute policy. Each one builds the real transaction an attacker would send, with a throwaway friendbot key as the source, and simulates it. Nothing is signed or submitted, so nothing is spent, and every refusal is what the chain would return. Each result shows the decoded error, one sentence on why it failed, and the contract test that proves it, by file and line.

The attacks: rescue while HF is above the trigger (`HfAboveTrigger` 302); a fee above the curve (`FeeAboveBound` 316); repay more than 1% over what is needed (`AboveNeeded` 312); send the repay somewhere else (`WrongParties` 206) or the fee to the wrong keeper; smuggle a Borrow or WithdrawCollateral into the submit; use the rescue delegate without arming it (`NotArmed` 201) and replay a used arm; rescue a paused account (`Paused` 103); call the account without its owner (host `Error(Auth, InvalidAction)`) or through the delegate (`WrongRoot` 205).

The OpenZeppelin attacks: name the wrong rule for a call (the pool rule for a PUSD transfer, the debt rule for the pool, both `UnvalidatedContext` 3002), the owner's rule without the owner (3002) or a rule the account does not have (`ContextRuleNotFound` 3000); bring a signer of your own (`UnauthorizedSigner` 3016); remove a Parachute rule, upgrade the account or lift the owner's pause through a Parachute rule (3002 each); take PUSD or smuggle a Borrow through the rules with no rescue running (the policy's `NotArmed` 702, with `WrongFeeRecipient` 715 and `WrongRequestType` 706 behind it); replay an OpenZeppelin rescue (`ArmStale` 703, `NotArmed` 702 or `RepayUsed` 711); rescue a paused OpenZeppelin account (`Paused` 722). The 3000s come from the account itself, before any policy runs; the 700s from the Parachute policy ([contracts/oz/policy](contracts/oz/policy/src/lib.rs)), each proven in [contracts/guard/tests/oz_account.rs](contracts/guard/tests/oz_account.rs).

When a refusal happens inside an account's authorization, the chain itself returns only `Error(Auth, InvalidAction)`. The page reads the simulation's diagnostic events for the contract error raised inside `__check_auth`, with the contract that raised it, and shows that under "Chain said". The count at the top includes only attacks whose events carry the expected error from the expected contract. If no event names one, the result says "Refused: auth failure" and points to the test for the specific reason.

One limit of a live chain: the rescue delegate holds an arm only for the ledger of the guard's own rescue, and a simulation always runs in a later ledger. The delegate checks the shape of the call first, so a wrong recipient (206) or a call made outside the guard (205) is refused before the arm is read. Every other direct call through the delegate meets `NotArmed` (201), or `ArmStale` (202) while a used arm is still stored. The page also shows the check behind it (`WrongFeeRecipient` 215, `WrongRequestType` 207, `ArmConsumed` 203), with the test that proves it.

The targets are two live Parachute accounts made by `npm run setup:break` and two live OpenZeppelin accounts made by `npm run setup:break -- --oz` ([deployments/break-targets.json](deployments/break-targets.json)). `npm run break` runs the same attacks from the command line; `npm run e2e:break -w web` checks the page at desktop and phone width.

<a href="docs/screenshot-break.png"><img src="docs/screenshot-break-top.png" alt="24 of 24 refused with the expected error shown by the chain" width="720"></a>

<sub>The top of the page after "Run all 24 attacks". Click it for all twenty-four.</sub>

## Who it is for

- **Blend borrowers** who do not want to watch a health factor at 3 a.m. and do not want to hand a bot their keys.
- **Wallets and apps that embed Blend.** A "protect this loan" toggle is a reserve, three numbers and one registration.
- **Keepers.** Anyone with a funded key can run `npm run keeper -- --watch` and earn the fee. Today we run two, each checking every ledger from a small Azure VM in a different region (Italy North and Malaysia West), and the badge on both pages shows both heartbeats and each one's rescues ([Italy North](https://stellar.expert/explorer/testnet/account/GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD), [Malaysia West](https://stellar.expert/explorer/testnet/account/GCGSAFWZ5N62GIIHIHICZQO663LPRSXDPMXAMN2KS4ONMXUYPIBWUTZY)). See [Run your own keeper](#run-your-own-keeper).

## Add Parachute to your app

A wallet can offer protection with the same `packages/core` functions the /protect page uses. [examples/protect-a-loan.ts](examples/protect-a-loan.ts) does the whole flow in about 20 lines: deploy the user's Parachute account, open a loan inside it, set the reserve, register, read the status, pause and resume. `npm run example:protect` runs it on testnet with a fresh friendbot key and prints a link for every transaction. [docs/integrate.md](docs/integrate.md) explains each call, what the user signs and what to tell them.

## Already have a Blend loan?

Most Blend loans sit in a plain wallet, where nothing can rescue them. On [/protect](https://sohamjuneja.github.io/parachute/protect/), "Move my existing loan" moves yours into your Parachute account, "Make a test wallet loan" gives you one to try it on, from a test key or a wallet such as Varial (your wallet signs a supply and borrow on the demo pool, after a PUSD trustline if it has none). `npm run drill:migrate` does the same from the command line.

**How it works.** [contracts/migrator](contracts/migrator) runs a loop on the pool. In each step your account supplies the XLM your wallet just withdrew and borrows the debt asset, and your wallet repays with it. Each step is planned to leave both loans at about HF 1.01. Blend refuses any submit that would leave a loan under its own minimum of 1.00001, and the migrator checks both loans against 1.01 when the transaction ends, so the 1.01 floor holds per transaction, not per step. If anything fails, the whole transaction does nothing. The migrator never holds funds, and it checks that before it finishes ([lib.rs:306-309](contracts/migrator/src/lib.rs#L306-L309)). It only moves a loan into the account your wallet deployed itself: it derives that address from your wallet and the account's salt, and refuses any other contract with NotWalletsAccount, even one whose `owner()` names your wallet ([lib.rs:236-243](contracts/migrator/src/lib.rs#L236-L243)).

**How many steps.** With combined HF H and floor f = 1.01, each step moves about (H - f) / f of the debt, so a full move takes about f / (H - f) steps: 6 at HF 1.2, 12 at 1.1, 26 at 1.05 ([packages/core/src/migrate.ts](packages/core/src/migrate.ts)). Every transaction is planned from fresh chain state, and /protect shows the transaction count and the total fee before the first signature.

**Limits.**

- At most 8 steps per transaction, because each step emits about 1.7 KB of contract events and the network caps a transaction at 16,384 bytes (`tx_max_contract_events_size_bytes` in testnet's settings). A longer move is split into chunks, and between chunks both loans sit near the HF the loan had.
- **Neither half is protected between move transactions.** The part still in your wallet is a plain Blend loan, and the part in your account is not registered with the guard until you turn protection on after the move. Sign the transactions one after another.
- If Blend opens a liquidation auction on your wallet between transactions, the next transaction cancels it first (Blend allows that only while the loan is healthy again, above 1.01 here); otherwise /protect stops and says so.
- The floor is 1.01, so a loan at or under it cannot be moved. Repay some first.
- One approval per transaction, so your wallet signs once for each. At HF 1.05 that is 5 approvals on the demo pool: 4 moves plus the last transaction, which collects a few stroops of dust back to your wallet.
- The closing move names the amount it withdraws, so no amount your account approves can change between signing and the ledger.
- Only XLM collateral and the pool's debt asset move.

**Drills** (2026-12-27). On the demo pool a 10,000 XLM loan at HF 1.05 moved in 4 transactions plus a dust collect, for 0.114 XLM in fees, and on Blend's own TestnetV2 pool a 2,000 XLM loan at HF 1.04 in 5 plus the dust collect, for 0.174 XLM, with no retries; in both, the migrator refused a look-alike account with NotWalletsAccount (608), and public keeper Italy North rescued the moved loan 11 seconds after the price drop or registration. Every transaction is linked in [research/migrate-drill/](research/migrate-drill/README.md).

## Works with OpenZeppelin smart accounts

A wallet built on an [OpenZeppelin smart account](https://github.com/OpenZeppelin/stellar-contracts) (OpenZeppelin Contracts for Stellar v0.8.0) can be protected without the Parachute account. The guard, the rescue delegate and the Parachute account are unchanged; a policy does the work ([contracts/oz](contracts/oz/README.md)).

- **How the policy works.** The account's owner adds two context rules, one for calls to the pool and one for the debt asset. Neither has a signer, and each has Parachute's policy as its only policy. OpenZeppelin lets a rule with no signers authorize a call when every policy on it accepts ([storage.rs:358-364](https://github.com/OpenZeppelin/stellar-contracts/blob/ddc327eb92d63709436da3a8455f641c2d5476c5/packages/accounts/src/smart_account/storage.rs#L358-L364)). A keeper calls `guard.rescue` as usual and names the two rules. The guard arms the rescue delegate for that ledger, and the policy reads the arm through the delegate's `get_arm(account)`, so it approves a rescue only when the guard has measured the loan under its trigger ([policy/src/lib.rs](contracts/oz/policy/src/lib.rs)).
- **What it approves.** One repay of the account's own debt from its own reserve, up to the armed amount; the pool pulling exactly that total; and the armed fee to the armed keeper. Each happens at most once, in the armed ledger. Every other call still needs the account's own signers. The owner can pause through the policy's `set_paused`, and then every rescue fails with `Paused` (722). The pause stays set if the rules are removed and added again; only `set_paused(false)` lifts it.
- **On /protect.** Choose "I use an OpenZeppelin smart account". A wallet key such as Varial deploys one (or connects one it owns), adds the two rules (two transactions, because a transaction holds one contract call), pays their rent for about 180 days (one `ExtendFootprintTTL` over both rules and the policy entry they name), opens a loan or moves one in, sets the reserve and registers, and can pause or resume through the policy. The rent step is what lets the public keepers take over: they keep a smart account's rules alive only once those live more than 30 days, and OpenZeppelin's account extends a rule to 30 days at most when it reads one ([mod.rs:570-571](https://github.com/OpenZeppelin/stellar-contracts/blob/ddc327eb92d63709436da3a8455f641c2d5476c5/packages/accounts/src/smart_account/mod.rs#L570-L571)). An account still holding rules for the first policy (below) is shown them, and the page removes them before adding the new ones. `npm run web:e2e:oz` runs that whole path, including an old rule to remove and the rent, after which the rules live 180 days ([39bdf00e](https://stellar.expert/explorer/testnet/tx/39bdf00e59dd5046abe445419c41c74976e7cb38cc17549df5e1495ae5d29501)), then a crash drill while paused (refused with `Paused`) and one after resuming, which took the loan from HF 1.025 to 1.150 ([4668e40f](https://stellar.expert/explorer/testnet/tx/4668e40fc210cb195afd374cd0333f65b4672f6abe21fc264680d59867ffff77)).
- **On testnet.** Policy [`CBA7QWAI`](https://stellar.expert/explorer/testnet/contract/CBA7QWAIKGBIW42B3IBDLASAJ55RY4VS3USAC2IQQY4DOPZBUPUXN3MT) for the demo pool's guard pair (deploy [d5db1e8b](https://stellar.expert/explorer/testnet/tx/d5db1e8b19c4c722162c733be04530ce762d52df3716f2d76eb2361bae087477)) and [`CAZJECRU`](https://stellar.expert/explorer/testnet/contract/CAZJECRUJEKQBSCETVC5MWBMV2SIDZ5LRTITXRPDJM3QRJS2LSCHGKKO) for Blend's TestnetV2 pool (deploy [75270583](https://stellar.expert/explorer/testnet/tx/752705831c6e5b1bff05800014bdc91fc8a5da7c59a22fd11f42f7f0ca154b7e)), wasm `330fd34e`; the account is OpenZeppelin's wasm `223a4d56`. They replace the first deployment (`CCGHG5XB` and `CBOI3XTQ`, wasm `056ee0fa`) after a review: a pause now survives removing and re-adding the rules, and `install` extends the account's instance and code to the full TTL. An account made on the first policy removes its two rules and adds them again for the new id.
- **Drill.** `npm run drill:oz` does it from the command line with OpenZeppelin's multisig example account, owned by a friendbot key, and waits for a public keeper. On the redeployed policy, Italy North rescued one on the demo pool 22 seconds after the price drop, HF 1.0208 to 1.1500 ([75c16d7e](https://stellar.expert/explorer/testnet/tx/75c16d7ed84a8512121dfe35ea278bcedbccc8469486766c976965fa8d35d55b)), and one on Blend's TestnetV2 pool 11 seconds after registration, HF 1.0384 to 1.1500 ([d1a4d99d](https://stellar.expert/explorer/testnet/tx/d1a4d99d298ac945d117aedca9e3a5f460a8a91099a5f50bd0df631c5d1c2c6c)). With Italy North stopped (`deploy/azure/drill-failover.sh 1 --oz`), Malaysia West rescued one 34 seconds after the drop ([4ed07fb0](https://stellar.expert/explorer/testnet/tx/4ed07fb0ee9deb9a76feb9bf14c411bba0a141c4b30e66f9cdd9e23f9f491422)).
- **Protect with a passkey (testnet).** /protect can also make an OpenZeppelin smart account whose one signer is a passkey, built on SDF's [Smart Account Kit 0.11.1](https://github.com/stellar/smart-account-kit/releases/tag/v0.11.1). The kit deploys OZ's multisig example account (wasm 223a4d56, the one the keepers already watch) with `Signer::External(SDF's testnet WebAuthn verifier CC7EKIHQ...OM3F, the passkey's public key)`. Face ID, Touch ID or Windows Hello then signs every owner action: the two Parachute rules, the loan or the move into the account, the reserve, register, pause and resume, each after the page has decoded that exact transaction. A key the page keeps in the browser, funded by friendbot, pays the fees; it is not a signer on the account and cannot move anything in it. We do not use OpenZeppelin Relayer (Channels): SDF's testnet relayer proxy sponsors only the kit's own account builds and an account's calls on itself, not `pool.submit` or `guard.register`, and the rules' rent is an ExtendFootprintTTL, which Channels cannot carry. The keepers needed no change. A passkey-owned account ([CA5P36IP...WAEL](https://stellar.expert/explorer/testnet/contract/CA5P36IPIVXVECEHGUSEAEPGF75IEU3SL6P546ZPSMBDP7VZG57EWAEL)) was rescued by the public keeper in Italy North 22 s after the price drop ([tx 3c312065](https://stellar.expert/explorer/testnet/tx/3c312065fbdff422d73da62fc703177d2aab71c8273f3606527a495eca82f7cd)), and a keeper's TTL pass took it into upkeep (`npm run drill:oz -- --passkey`, record in `deployments/testnet.json` oz.drill.passkey). `npm run web:e2e:passkey` runs the whole path in Chrome with a virtual WebAuthn authenticator at 1366 and 390 px (218 s and 219 s): the passkey signed 7 times, the rescue none. Without an indexer, the account is found again only in the browser that made it. The kit is unaudited: its README says the SDK, demo, relayer proxy and indexer integration "have not received an independent third-party security audit" (OpenZeppelin's audit of the smart-account contracts, rc v0.7.0, has a different scope). So this path stays on testnet. Code: [oz-passkey.ts](packages/core/src/oz-passkey.ts) (kit wiring and the passkey signer), [passkey-kit.ts](packages/core/src/passkey-kit.ts) (version and audit note), [web/src/protect/](web/src/protect/) (the page).

## Alerts

Parachute can tell you on Telegram when something happens to a protected loan. After "Turn on protection", /protect shows a "Get alerts on Telegram" link to [@parachute_alerts_bot](https://t.me/parachute_alerts_bot), which opens the bot with your account filled in. Or send it `/watch <C... account>`; `/unwatch <account>` stops one, `/unwatch` alone stops all, and `/list` shows what the chat watches.

You get an alert when a keeper rescues the loan, when its health factor is within 0.02 of your trigger, when the reserve is below what one rescue needs, when protection has been paused for over 24 h, and when your pool's oracle is more than 5% off the market ([Oracle check](#oracle-check)). You get at most one alert of each kind per account an hour.

Alerts are off-chain only: the bot reads the chain and never signs anything. It runs as [keeper/src/alerts-service.ts](keeper/src/alerts-service.ts) on the Italy North keeper VM. Subscriptions live in a root-only directory there (`/var/lib/parachute-alerts`, mode 0700). The bot token is set from a hidden prompt ([deploy/azure/set-alerts-secret.sh](deploy/azure/set-alerts-secret.sh)), never from a file in the repo.

Drill (2026-12-28, testnet): `npm run drill:keeper -- --alerts-chat <id>` opened a loan, subscribed a chat and dropped the price. The public keeper Malaysia West rescued it 35 s later ([03cf1b1f](https://stellar.expert/explorer/testnet/tx/03cf1b1fdb10fe994cf7b4f84a80d83b50a21d84158b2ded569d90562f31ae96)), and Telegram took the alert 2 s after the rescue ledger closed.

## Oracle check

Parachute compares a pool's oracle with the market and warns when they disagree. It is a warning only: a rescue keeps following the pool's own oracle, because that is the price Blend liquidates on.

Why: in its DeFi security standards, the Stellar Development Foundation tells teams to "[t]rust no single price feed for liquidation decisions if you can avoid it" ([SDF](https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices)). The YieldBlox pool shows what one feed can do: on 2026-02-22 an attacker pushed USTRY from about $1.06 to about $107 on Stellar's own exchange, the pool's oracle passed that price on, and the pool lost over $10 million ([BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)). A borrower cannot change their pool's oracle, but they can be told when it drifts.

The check ([packages/core/src/oracle-check.ts](packages/core/src/oracle-check.ts)) reads XLM and USDC from the providers on [SDF's list](https://developers.stellar.org/docs/data/oracles/oracle-providers), drops stale prices, and takes the median. More than 5% off is a warning. With fewer than two fresh prices it gives no verdict. Read on 2026-12-30 at 21:03 UTC:

| Provider | How it is read | Testnet | Mainnet | XLM and USDC on testnet | XLM and USDC on mainnet |
|---|---|---|---|---|---|
| Reflector | SEP-40 `lastprice` | [`CCYOZJCO`](https://stellar.expert/explorer/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) | [`CAFJZQWS`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN) | $0.10607, $0.99996 | $0.10607, $0.99996 |
| RedStone | SEP-40 on mainnet, its multi-feed adapter on testnet | [`CBIHT4HV`](https://stellar.expert/explorer/testnet/contract/CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3) | [`CBMGLKUQ`](https://stellar.expert/explorer/public/contract/CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF) | $0.10615, $0.99987 | $0.10614, $0.99989 |
| Chainlink | `latest_round` on one proxy, not SEP-40 ([feed ids](https://docs.chain.link/data-feeds/price-feeds/addresses?network=stellar)) | [`CBUF6IAD`](https://stellar.expert/explorer/testnet/contract/CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4) | [`CDQBHEUG`](https://stellar.expert/explorer/public/contract/CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ) | $0.10620, $0.99980 | $0.10622, $0.99979 |
| Pyth | a verifier for signed updates; it stores no price | [`CAYFT5JE`](https://stellar.expert/explorer/testnet/contract/CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52) | [`CACZ3GBA`](https://stellar.expert/explorer/public/contract/CACZ3GBAKUPIAFRILUFO27J5RUH5GJ2VSJ46LP6GJYSKGDRTQ5MS3HCH) | nothing to read | nothing to read |

You see it in three places:

- **/protect:** a line on the dashboard when they agree, a boxed warning when they do not, with every price and its age.
- **Telegram:** "your pool's oracle disagrees with the market by N%", limited like the other [alerts](#alerts).
- **`npm run live-risk -- --oracle`:** Blend's mainnet pool Fixed v2.1. On 2026-12-30 it agreed with the median on XLM and USDC to within 0.1%. Its XLM price was Reflector's, with the same timestamp.

**On testnet the warning is expected.** The demo oracle is set by hand and crashed on purpose (XLM sits at $0.30 between crashes), and Blend's TestnetV2 pool uses a mock oracle (XLM at $0.42), so both are far from the market price of about $0.11. On those two pools it is no risk, so /protect shows it as a plain note, and the bot sends it once per subscription and says why when you `/watch`.

It checks XLM and USDC only, so it would not have flagged USTRY itself.

## How to run

Requirements: Node 22.18 or newer. No API keys, no wallet, no accounts. Everything uses fresh testnet keys funded by friendbot.

```
git clone https://github.com/SohamJuneja/parachute.git
cd parachute
npm ci
npm run demo
```

On Windows the same commands work in PowerShell, with one catch: Windows PowerShell's default execution policy is Restricted on Windows client computers ([Microsoft](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies)), so `npm` (which PowerShell resolves to npm's `npm.ps1` shim) stops with "running scripts is disabled on this system". Type `npm.cmd` in place of `npm` (`npm.cmd ci`, `npm.cmd run demo`, `npm.cmd test`), or allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. Command Prompt, Git Bash and WSL are not affected. Rust and the Stellar CLI are only needed to rebuild the contracts (`cargo test`, `npm run verify:wasm`), not for the demo or `npm test`.

`npm run demo` opens the two loans, crashes the price, lets a keeper rescue the protected one, opens a real auction on the other and prints both outcomes with a stellar.expert link for every transaction. A fresh clone has no `.keys/`, so the run makes five throwaway testnet keys (a price setter, two loan owners, a keeper and a liquidator) and friendbot funds them, as the web demo does. It takes about 2.5 minutes, plus up to about 200 seconds more if another run holds the oracle lock (see below). The unprotected fill is projected from the live auction with a mirror of Blend's auction math, because a real fill takes about 15 minutes of ledgers. `npm run demo:full` waits for a real liquidator to fill it (about 17 minutes) and writes [docs/evidence.json](docs/evidence.json).

Every command, with one line and its measured time, is in [AGENTS.md](AGENTS.md#commands). Also: `npm run web:dev` runs the web app locally, `npm run setup:testnet -- --fresh` deploys the whole stack yourself (about 7 minutes on a fresh clone, about 4 of them on-chain), and `npm run mainnet:rescue -- --dry-run` simulates one rescue on Blend's mainnet "Fixed v2.1" pool and sends nothing ([scripts/mainnet/](scripts/mainnet/README.md)).

The demo moves a shared oracle, so a run holds an on-chain lock on it for about 200 seconds. If someone else is mid-run, yours waits and then starts by itself. One holder keeps the lock at most 120 ledgers (about 10 minutes) in total; `npm run demo:full` waits longer than that for its fill, so it lets the oracle go for 12 ledgers and then takes it back.

## Run your own keeper

The guard pays whichever keeper lands a rescue first, from the rescued account's own reserve, and only when its own health check says the loan is under its trigger. A keeper needs no permission and no registration, only a funded key. Today we run two public keepers, but nothing makes them special: if both stop, every protected loan can still be rescued by anyone running the same code.

```sh
npm ci
stellar keys generate my-keeper --network testnet --fund   # any funded testnet key will do
KEEPER_SECRET=$(stellar keys secret my-keeper) npm run keeper -- --watch
```

On every new ledger it checks every account registered with both guards in `deployments/testnet.json` (the demo pool's and Blend's TestnetV2 pool's) and rescues any under its trigger, skipping paused accounts and rescues whose fee would not cover 1.5 times the network fee. How it finds accounts, the one demo-only rule and where it keeps state: [deploy/azure/README.md](deploy/azure/README.md#what-a-keeper-does).

### The public keepers

We run two, `npm run keeper:service` on two Azure for Students `Standard_B1s` VMs in italynorth and malaysiawest, each with its own key, which reaches its VM only through `az vm run-command`, into a root-only file. No inbound ports are open. Both watch every loan; the first rescue to land wins, and the guard refuses the other's. In the failover drill each was stopped in turn and the other rescued a fresh loan 12 seconds after the price drop. The service's heartbeat, daily TTL pass, logs and restarts, the drill transactions, the scripts and the cost (about $21 a month from the student credit) are in [deploy/azure/README.md](deploy/azure/README.md). [keeper-worker/](keeper-worker/README.md) is an optional Cloudflare Workers alternative with a one-minute cron; it is not deployed.

## Security notes

The full notes, with every test and transaction link, and the three review rounds are in [SECURITY.md](SECURITY.md). In short:

- **A keeper cannot steal.** Your account authorizes, through the delegate, only a repay of your own debt into your own position and one capped fee ([hostile-spender test](contracts/guard/tests/rescue_auth.rs#L309-L338)).
- **A keeper cannot act early.** The guard reads your HF from the pool and the pool's own oracle on-chain, with math that matches Blend to the stroop ([boundary test](contracts/guard/tests/blend_spike.rs#L294-L316)).
- **Fees are capped.** At most 2% of the smaller of the amount and your debt, and your trigger, target and cap are bounded on-chain.
- **Strangers cannot run up the keeper's costs.** It keeps alive only accounts running our account wasm, or OpenZeppelin smart accounts with the Parachute policy installed whose owner has paid their rule entries past 30 days (/protect, `drill:oz` and `setup:break -- --oz` do it right after adding the rules). It extends them only within 30 days of expiry (60 for an OpenZeppelin account's rules), and spends at most 5 XLM per daily pass on them.
- **What a stranger can cost a public keeper**, and what they cannot make it do: [SECURITY.md](SECURITY.md#what-a-stranger-can-cost-a-public-keeper).
- **The demo oracle is the weak spot, on purpose.** Anyone holding its lock can move testnet prices, and an attacker rotating keys can hold that lock; this affects only the demo pool, never Parachute's contracts ([details](SECURITY.md#b3-the-lock-and-key-rotation)).

A normal rescue uses about 16 million CPU instructions, 4.0% of the limit (`npm run measure:rescue`).

## Testnet deployment

Run `b09d84c2780d723c`, deployed 2026-12-23 and partly redeployed by the security fixes on 2026-12-24. The guard is [`CA6PJV54`](https://stellar.expert/explorer/testnet/contract/CA6PJV54ER3EERAHDHTHTM73XEGNVQ5XVOWY3DRTRC34BNA53Y5A3KDK), and Blend's own TestnetV2 pool has a second guard built from the same code, [`CAAV7SJK`](https://stellar.expert/explorer/testnet/contract/CAAV7SJK3S2DND72OKTKON2LFFEZZAEAJ25U6EG2HILHYSP2UEB3OE4P). Every contract, with links: [deployments/README.md](deployments/README.md). To check that the deployed code is this code: `npm run verify:wasm`.

## Mainnet readiness

We chose testnet for the hackathon, but we checked how far mainnet is. We test against Blend v2.1 itself: Blend's mainnet pool "Fixed v2.1" (`CBAKAZUE`), its backstop and its factory run the wasm we test against, byte for byte: pool `a41fc53d`, backstop `c1f4502a`, factory `31328050` ([which Blend](#which-blend)).

We fetched those exact files into [vendor/blend-v2.1/](vendor/blend-v2.1/SOURCES.md), and the whole guard test suite passes against them, including the one-stroop HF boundary (`cargo test -p guard --features blend-mainnet`). Mainnet would use the same guard, delegate and account wasm as testnet (`3036a348`, `066e34ce`, `339a5547`).

A dry run on mainnet simulates the three uploads at about 60.5 XLM and projects about 96 XLM in total. Almost all of that is rent for keeping the code on chain for 120 days and then extending it. Nothing was sent. Details and the script: [scripts/mainnet/README.md](scripts/mainnet/README.md).

## Built on Stellar's 2026 toolbox

The official tools Parachute uses, from the hackathon's [Resources tab](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources). Hubble and Horizon are not on that list, so their links go to Stellar's docs.

| Tool | What we use it for | Code |
|---|---|---|
| Protocol 27 "Zipper", delegated authentication, CAP-71 ([upgrade guide](https://stellar.org/blog/foundation-news/stellar-zipper-protocol-27-upgrade-guide), [example](https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth)) | Your account hands a keeper's authorization check to the rescue delegate, so a rescue needs no key of yours | [account/src/lib.rs:139](contracts/account/src/lib.rs#L139), [rescue_delegate/src/lib.rs:162](contracts/rescue_delegate/src/lib.rs#L162) |
| Protocol 30 "Bell": Stellar CLI 30.0.1, Soroban Rust SDK 30.0.0, JavaScript SDK 17.4.0 ([software versions](https://developers.stellar.org/docs/networks/software-versions)) | The CLI builds and deploys the contracts, the Rust SDK is what they are written in, and the JS SDK builds every transaction in the CLI, the keepers and the web app. We build against Protocol 30 but use none of the host functions it added | [Cargo.toml:21](Cargo.toml#L21), [contracts.yml:54](.github/workflows/contracts.yml#L54), [package.json:61](package.json#L61) |
| OpenZeppelin Contracts for Stellar v0.8.0 ([docs](https://developers.stellar.org/docs/tools/openzeppelin-contracts)) | The Parachute policy lets the same guard rescue an OpenZeppelin smart account; OpenZeppelin's multisig example is the account we test it on | [oz/policy/src/lib.rs:277](contracts/oz/policy/src/lib.rs#L277), [oz/account/src/lib.rs](contracts/oz/account/src/lib.rs) |
| Blend v2.1 ([deployments](https://docs.blend.capital/mainnet-deployments)) | The lending pool, unmodified. The guard reads the pool's own oracle and mirrors Blend's health math to the stroop | [vendor/blend/SOURCES.md](vendor/blend/SOURCES.md), [guard/src/lib.rs:288](contracts/guard/src/lib.rs#L288), [blend_spike.rs:294-316](contracts/guard/tests/blend_spike.rs#L294-L316) |
| Stellar Wallets Kit 2.8.0 ([site](https://stellarwalletskit.dev)) | Connects Varial, xBull, Albedo, Lobstr and the other kit wallets on /protect | [web/src/protect/wallet.ts:56](web/src/protect/wallet.ts#L56) |
| Varial ([announcement](https://stellar.org/blog/foundation-news/freighter-is-now-varial)) | The wallet we test /protect with. The account's owner check is shaped around it: the wallet signs an ordinary transaction and the account calls `owner.require_auth_for_args` | [web/README.md:30](web/README.md#L30) |
| Property testing ([fuzzing and property testing](https://developers.stellar.org/docs/build/guides/testing/fuzzing)) | proptest 1.11.0: four properties, 256 cases each, against Blend's pool wasm with real delegated auth (a rescue never lowers HF, the fee stays under the curve, an arm is never used twice, the guard never panics) | [guard/tests/properties.rs:245](contracts/guard/tests/properties.rs#L245) |
| Hubble ([docs](https://developers.stellar.org/docs/data/analytics/hubble)) | Every user-liquidation fill on Blend's mainnet pools, from `crypto-stellar.crypto_stellar.history_contract_events_v2` | [research/README.md:77-97](research/README.md#L77-L97), [research/hubble_decode.ts](research/hubble_decode.ts) |
| Horizon ([docs](https://developers.stellar.org/docs/data/apis/horizon)) | The keeper status badge reads each keeper's heartbeat memo; the backtest prices assets with SDEX trade aggregations | [packages/core/src/heartbeat.ts](packages/core/src/heartbeat.ts), [research/backtest.ts:128](research/backtest.ts#L128) |
| Stellar RPC ([docs](https://developers.stellar.org/docs/data/apis/rpc)) | Every simulation, send, ledger entry read and event read, in the keepers, the scripts and the web app | [packages/core/src/chain.ts:65](packages/core/src/chain.ts#L65), [packages/core/src/alerts.ts:620](packages/core/src/alerts.ts#L620) |
| Stellar Registry ([12 Nov 2026 developer meeting](https://developers.stellar.org/meetings/2026/11/12)) | The five contracts' wasm is published by name and version on the testnet registry's `unverified` channel | [deployments/README.md](deployments/README.md#stellar-registry-testnet) |
| Stellar Lab ([lab.stellar.org](https://lab.stellar.org)) | Every deployed contract has a Lab link for its storage, spec and calls | [deployments/README.md](deployments/README.md) |

## What comes next

- The policy offered as a module wallets can install from their own UI, and the passkey path off testnet once the Smart Account Kit has an independent audit
- A second rescue action: add collateral instead of repaying
- Rescue with no reserve: flash-borrow the debt asset, repay, withdraw collateral, swap and settle in one transaction ([Blend flash loans](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/contract.rs#L484-L494))
- A keeper set with more than one operator, and fee data from real competition
- An audit, then mainnet

## Repository

| Path | What |
|---|---|
| `contracts/` | account, guard, rescue_delegate, migrator, and the demo oracle and comet mocks, in Rust |
| `contracts/oz/` | The Parachute policy for OpenZeppelin smart accounts and OpenZeppelin's multisig example account, in their own workspace (soroban-sdk 28) |
| `packages/core/` | Health and auction math, the rescue builder, the keeper, shared by the CLI and the web app |
| `keeper/`, `scripts/` | CLI keeper, liquidator, setup and demo |
| `deploy/azure/` | The two public keepers' VMs (`KEEPER=1` or `2`): create, set the key, status, stop and start, failover drill, update, teardown |
| `keeper-worker/` | An optional Cloudflare Workers alternative for the keeper (not deployed) |
| `web/` | The web app (Vite and React) |
| `research/` | Blend mainnet liquidation data and how it was pulled |
| `vendor/blend/` | Blend's release wasm (tag `v2.0.0`, the code Blend v2.1 runs) and sources |
| `deployments/`, `docs/` | Addresses, evidence and screenshots |

Built during Stellar Hacks: Full Orbit (December 2026) by Soham Juneja. Every line of Parachute's own code was written during the submission period, with Claude Code as a pair. Parachute's code is MIT. vendor/blend holds Script3's unmodified Blend release wasm (tag `v2.0.0`, the code Blend v2.1 runs) under its own license (see vendor/blend/SOURCES.md). Not affiliated with the Stellar Development Foundation or Script3.
