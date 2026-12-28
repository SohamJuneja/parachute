# Parachute

[![Contracts](https://github.com/SohamJuneja/parachute/actions/workflows/contracts.yml/badge.svg)](https://github.com/SohamJuneja/parachute/actions/workflows/contracts.yml)
[![Web demo](https://github.com/SohamJuneja/parachute/actions/workflows/pages.yml/badge.svg)](https://github.com/SohamJuneja/parachute/actions/workflows/pages.yml)
[![Live demo](https://img.shields.io/badge/live%20demo-testnet-2ea44f)](https://sohamjuneja.github.io/parachute/)

![A live run on testnet, sped up: XLM crashes, a keeper rescues the protected loan and its canopy opens, while the unprotected loan hits the ground and a liquidation auction opens on it](docs/demo.gif)

**Blend liquidates you at the bottom. Parachute repays a little, early, from your own reserve. Anyone can pull the cord, but only when the chain says you are falling.**

Built for Stellar Hacks: Full Orbit. Testnet only, test money only, not audited.

> **For judges**
>
> - **Try it:** the [live demo](https://sohamjuneja.github.io/parachute/) (no wallet, about 2.5 minutes), [protect a loan of your own](https://sohamjuneja.github.io/parachute/protect/) with a testnet wallet, and [try to break it](https://sohamjuneja.github.io/parachute/break/): twelve attacks on the live contracts, simulated, so nothing is spent.
> - **Real:** Blend v2.1's own contracts, unmodified ([which Blend](#which-blend)); every rescue, auction and fill is a testnet transaction you can open; the mainnet numbers come from Stellar's public data. Parachute also rescued a loan on **Blend's own TestnetV2 pool**, HF 1.0399 to 1.1500 ([54d68981](https://stellar.expert/explorer/testnet/tx/54d68981626bf63ff1b69896e1c5c53b444b4b3bed5c970134b8ce323f8c09cb)).
> - **Mocked:** the demo pool is our own deployment of Blend's contracts, its oracle is a demo oracle we can crash, PUSD stands in for USDC, and the web demo projects the unprotected loan's fill instead of waiting 15 minutes for one (a full run did wait, see [below](#what-it-looks-like)).
> - **Run it:** `npm ci`, then `npm run demo` (about 2.5 minutes on testnet), `npm test` (about 15 seconds) and `cargo test` (about 9 minutes from a cold build). No keys or accounts needed.
> - **Read next:** [which Blend](#which-blend), [what is real and what is not](#what-is-real-and-what-is-not), [how a rescue works](#how-it-works), [add Parachute to your app](#add-parachute-to-your-app), [move a loan you already have](#already-have-a-blend-loan), [SECURITY.md](SECURITY.md).

## Which Blend

- **Blend v2.1, byte for byte.** Our testnet pool, backstop and factory run the same three wasm files as Blend's mainnet v2.1 deployment (factory [`CACUXRNB`](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL), pool "Fixed v2.1" [`CBAKAZUE`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO), backstop [`CCS4AZ5O`](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ)) and as Blend's own testnet ([blend-utils testnet.contracts.json](https://github.com/blend-capital/blend-utils/blob/3e719416/testnet.contracts.json), pool TestnetV2): pool `a41fc53d`, backstop `c1f4502a`, factory `31328050`. Blend publishes that code in [blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) under the tag `v2.0.0` ([vendor/blend/SOURCES.md](vendor/blend/SOURCES.md), [vendor/blend-v2.1/SOURCES.md](vendor/blend-v2.1/SOURCES.md)).
- **Not the old v2 deployment.** The older v2 deployment (backstop [`CAQQR5SW`](https://stellar.expert/explorer/public/contract/CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7), factory [`CDSYOAVX`](https://stellar.expert/explorer/public/contract/CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU)) runs those same three files, fetched from mainnet on 2026-12-29. So v2.1 is the same code with new instances, not new code. The old deployment is the one that took the February 2026 YieldBlox loss, and it is closed: on 2026-12-29 all 12 pools its factory lists were on ice, frozen or never activated (status 2 to 6; Blend refuses new borrowing at any status above 1, [pool.rs:75-82](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/pool/pool.rs#L75-L82)). Its backstop reports 0 BLND and 0 USDC behind both FixedV2 and YieldBloxV2, below the threshold a pool needs to stay active ([status.rs](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/pool/status.rs#L43-L49)). The one pool open for borrowing is v2.1's "Fixed v2.1" (status 0).
- **Why the oracle matters.** The YieldBlox loss came from how that pool priced its collateral: the attacker pushed up the market price of USTRY, the pool's oracle passed it on, and the pool lent against it ([Rekt](https://lumenloop.com/news/yieldblox-rekt), [Blockaid](https://www.blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack)); the DAO then froze the pool ([proposal 40](https://lumenloop.com/governance/freeze-yieldblox-pool)). That is why the guard prices with the pool's own oracle, read on-chain from `get_config()`, and why the pool's choice of oracle is the borrower's real risk: Parachute sees the same price the pool sees.

## What is real and what is not

Real:
- Blend v2.1 contracts, unmodified: the release wasm Blend publishes under the tag `v2.0.0`, the same bytes Blend's mainnet v2.1 deployment runs ([vendor/blend/SOURCES.md](vendor/blend/SOURCES.md) has the tag and hashes)
- every rescue, auction and fill is a testnet transaction you can open
- the mainnet liquidation data comes from Stellar's public Hubble dataset

Not real, on purpose:
- **The pool is our own deployment** of Blend's contracts on testnet, so the demo can crash a price. Parachute also rescued a loan on Blend's own TestnetV2 pool with the same contract code, from HF 1.0399 to 1.1500 ([54d68981](https://stellar.expert/explorer/testnet/tx/54d68981626bf63ff1b69896e1c5c53b444b4b3bed5c970134b8ce323f8c09cb)).
- **The oracle is a demo oracle** that anyone can move while they hold its lock. That is how the page crashes XLM.
- **PUSD stands in for USDC.** The backstop's LP token is a small mock.
- **The unprotected loan's fill is projected** in the web demo and in `npm run demo`, from Blend's own auction math on the live auction. `npm run demo:full` waits for a real liquidator instead.
- **Not audited.** Three review rounds, none of them a human audit ([SECURITY.md](SECURITY.md)). Do not use this on mainnet as it is.

## Words used here

- **HF (health factor):** Blend's measure of a loan's safety, your collateral's value times its collateral factor divided by your debt's value grossed up by its liability factor. Below 1.0 anyone can start liquidating you.
- **Keeper:** anyone who sends the rescue transaction. They need no permission, only a funded key, and the contract pays them a fee from your reserve.
- **Reserve:** some of the debt asset kept in your Parachute account next to the loan, so a rescue has something to repay with.
- **k:** how many ledgers (about 5 seconds each) a Blend liquidation auction has been running. The liquidator's share of your collateral grows by 0.5% per ledger until k = 200.
- **PUSD:** our test stablecoin on testnet, standing in for USDC.
- **CAP-71:** the Stellar protocol change, live since protocol 27, that lets a contract account hand an authorization check to another contract ([Authentication delegation and address-bound Soroban credentials](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)). It is how the rescue delegate can approve a rescue without your keys.
- **Reverse Dutch auction:** a price that gets better for the taker as time passes. Here the keeper's fee bound rises as your HF falls, so the first keeper willing to work for a small fee rescues you early.

## The problem

When a Blend loan's health factor drops below 1.0, anyone can open a liquidation auction on it. The auction sells your collateral at a discount that grows every ledger until a liquidator decides it is worth taking. You lose the discount, and you are forced to sell at the bottom of the move.

Take the February 2026 crash. On Blend's mainnet pools, 19 liquidation fills from that window that we could price lost borrowers **$25,562** to the auction discount. A Parachute rescue of the same debt at the default trigger would have charged **$601** in fees (25 bps), about 42 times less. Even at the 200 bps maximum fee it is $4,809.

| 243 priced fills, USD | Lost to the discount | Rescue fee at trigger 1.05 (25 bps) | At the 200 bps maximum |
|---|---|---|---|
| Feb 2026 window (19 fills) | $25,562 | $601 | $4,809 |
| All fills, May 2025 to Dec 2026 | $35,180 | $1,021 | $8,165 |
| Median per fill | $0.72 | $0.08 | $0.61 |

To be straight about it: losses are concentrated. Five fills carry 72.5% of the total, and the median fill lost less than a dollar. This is a what-if, not a claim about what happened: it assumes every borrower had kept a reserve in a Parachute account and a keeper was live, and the dollar amounts are lower bounds. We priced the fills with free daily prices (Kraken and the SDEX through Horizon). Method and caveats: [research/backtest.md](research/backtest.md), rerun with `npm run backtest`.

Where the fills come from: we pulled every user-liquidation auction ever filled on Blend's mainnet pools (the v2 and v2.1 deployments) from Stellar's public Hubble dataset.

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

Nobody gets your keys. Anyone can run a keeper, and the fee goes to whoever lands the rescue first; today we run two, in different Azure regions, described [below](#the-public-keepers). If both stop, anyone can run the same code and get paid.

**Why a reserve instead of repaying now.** You could repay part of the loan today and sleep better, but then you carry a smaller loan all the time, crash or no crash. With a reserve you keep your loan size and only deleverage when the market forces it. The reserve can be borrowed from the same loan (the demo borrows 1,710 PUSD and keeps 400 of it as the reserve), so while nothing happens it costs only the interest on that part. Against a liquidation discount of several percent (a median of 2.9% of the debt repaid on mainnet, 7.9% in the February crash), that is cheap insurance.

## What it looks like

The demo opens two identical Blend loans: 10,000 XLM of collateral, 1,710 PUSD borrowed, 400 PUSD kept as a reserve. One has a Parachute. Then XLM falls from $0.30 to $0.245, then $0.225, then recovers to $0.30.

From our recorded full run on the current deployment (2026-12-24):

| | Protected | Unprotected |
|---|---|---|
| What happened | Rescued at HF 1.02, back to 1.15 | Liquidation auction, filled at k = 176 |
| XLM still held after the recovery | 10,000 | 5,181 |
| Equity change after XLM recovers to $0.30 | **-$2.20** | **-$368.44** |

The protected loan paid a 2.20 PUSD fee. The unprotected one lost almost half its collateral at the bottom of the move. Transactions: rescue [aa8ca12b](https://stellar.expert/explorer/testnet/tx/aa8ca12ba91f5ffafbe26745bd1869356def571c9dba7d4c19ae0395dd02349b), auction [4ffbce6d](https://stellar.expert/explorer/testnet/tx/4ffbce6d0d824516bb32df1e145e4d0f2996184f73432fc69d45df121108a2e1), fill [64625a3e](https://stellar.expert/explorer/testnet/tx/64625a3e1d07d3357126fd8c43d97ed57c25c50ec2e35546d541931bd011d10b).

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

[Try to break it](https://sohamjuneja.github.io/parachute/break/) runs twelve attacks against the deployed testnet contracts. Each one builds the real transaction an attacker would send, with a throwaway friendbot key as the source, and simulates it. Nothing is signed or submitted, so nothing is spent, and every refusal is what the chain would return. Each result shows the decoded error, one sentence on why it failed, and the contract test that proves it, by file and line.

The attacks: rescue while HF is above the trigger (`HfAboveTrigger` 302); a fee above the curve (`FeeAboveBound` 316); repay more than 1% over what is needed (`AboveNeeded` 312); send the repay somewhere else (`WrongParties` 206) or the fee to the wrong keeper; smuggle a Borrow or WithdrawCollateral into the submit; use the rescue delegate without arming it (`NotArmed` 201) and replay a used arm; rescue a paused account (`Paused` 103); call the account without its owner (host `Error(Auth, InvalidAction)`) or through the delegate (`WrongRoot` 205).

When a refusal happens inside an account's authorization, the chain itself returns only `Error(Auth, InvalidAction)`. The page reads the simulation's diagnostic events for the contract error raised inside `__check_auth`, with the contract that raised it, and shows that under "Chain said". The count at the top includes only attacks whose events carry the expected error from the expected contract. If no event names one, the result says "Refused: auth failure" and points to the test for the specific reason.

One limit of a live chain: the rescue delegate holds an arm only for the ledger of the guard's own rescue, and a simulation always runs in a later ledger. The delegate checks the shape of the call first, so a wrong recipient (206) or a call made outside the guard (205) is refused before the arm is read. Every other direct call through the delegate meets `NotArmed` (201), or `ArmStale` (202) while a used arm is still stored. The page also shows the check behind it (`WrongFeeRecipient` 215, `WrongRequestType` 207, `ArmConsumed` 203), with the test that proves it.

The targets are two live accounts made by `npm run setup:break` ([deployments/break-targets.json](deployments/break-targets.json)). `npm run break` runs the same attacks from the command line; `npm run e2e:break -w web` checks the page at desktop and phone width.

<a href="docs/screenshot-break.png"><img src="docs/screenshot-break-top.png" alt="12 of 12 refused with the expected error shown by the chain" width="720"></a>

<sub>The top of the page after "Run all 12 attacks". Click it for all twelve.</sub>

## Design choices

**Your account, not a vault.** The position never leaves the borrower's own contract account. The delegate can only approve a repay into it and a capped fee.

**Any keeper, paid.** There is no single bot to trust or keep alive. The fee curve pays strangers to rescue early.

**Real crash, real fill.** The demo moves a real on-chain oracle, and in our full run a real liquidator filled the twin on-chain. Nothing is simulated except the projection of that fill (in the browser and in `npm run demo`), and our full run checks it: at k = 176 the projection is 88% of the 5,476.2760000 XLM lot, 4,819.1228800 XLM, and the real fill ([64625a3e](https://stellar.expert/explorer/testnet/tx/64625a3e1d07d3357126fd8c43d97ed57c25c50ec2e35546d541931bd011d10b)) took exactly that, leaving the twin the 5,180.8771200 XLM recorded in [docs/evidence.json](docs/evidence.json) (`cards.twin.xlmHeld`). The projection code is [packages/core/src/auction.ts](packages/core/src/auction.ts).

## Who it is for

- **Blend borrowers** who do not want to watch a health factor at 3 a.m. and do not want to hand a bot their keys.
- **Wallets and apps that embed Blend.** A "protect this loan" toggle is a reserve, three numbers and one registration.
- **Keepers.** Anyone with a funded key can run `npm run keeper -- --watch` and earn the fee. Today we run two, each checking every ledger from a small Azure VM in a different region (Italy North and Malaysia West), and the badge on both pages shows both heartbeats and each one's rescues ([Italy North](https://stellar.expert/explorer/testnet/account/GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD), [Malaysia West](https://stellar.expert/explorer/testnet/account/GCGSAFWZ5N62GIIHIHICZQO663LPRSXDPMXAMN2KS4ONMXUYPIBWUTZY)). See [Run your own keeper](#run-your-own-keeper).

## Add Parachute to your app

A wallet can offer protection with the same `packages/core` functions the /protect page uses. [examples/protect-a-loan.ts](examples/protect-a-loan.ts) does the whole flow in about 20 lines: deploy the user's Parachute account, open a loan inside it, set the reserve, register, read the status, pause and resume. `npm run example:protect` runs it on testnet with a fresh friendbot key and prints a link for every transaction. [docs/integrate.md](docs/integrate.md) explains each call, what the user signs and what to tell them.

An existing Blend position is not moved. Parachute protects loans held by a Parachute account, so a new loan is opened inside the account. A user who wants an existing loan protected repays it and opens it again there.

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

**Drills** (2026-12-27, [research/migrate-drill/](research/migrate-drill/README.md)):

- Demo pool, 10,000 XLM at HF 1.05: 4 moves (8, 8, 8 and 2 steps) plus the dust collect, 0.114 XLM in fees, no retries. Public keeper Italy North rescued it 11 seconds after the price drop. Moves [1](https://stellar.expert/explorer/testnet/tx/bd00ceb2dfec86298d7799175aa29d5fb931c707ccd4286b2925e9fbf49fb775), [2](https://stellar.expert/explorer/testnet/tx/3fab7c80d7cf2513b1f3a7618afac9295e608e295994e3e1a37346e05a438f3d), [3](https://stellar.expert/explorer/testnet/tx/d829dc2efedba700d84905d1a4316c95b81cc8fc8cd763b1483de68bc44979fe), [4](https://stellar.expert/explorer/testnet/tx/e5b655a4a56266f12838a48293c202c2b2eaf140cc5e549c4fe9e79778d6408d); [dust](https://stellar.expert/explorer/testnet/tx/65196ae3ff4d93f70653fd5b6be802798cd327fb56c38575d2910a68ddc861db); [rescue](https://stellar.expert/explorer/testnet/tx/23c93fba68f7476190edf6f2169e2d6135d0097d7f1a21942055ad6fd2f58c53).
- Blend's own TestnetV2 pool, 2,000 XLM at HF 1.04: 5 moves (8, 8, 8, 8 and 3 steps) plus the dust collect, 0.174 XLM in fees, no retries. The pool is busy, so every move declares the pool's emission entries as written (see the drill notes). The loan was already under its 1.05 trigger, so public keeper Italy North rescued it 11 seconds after registration. Moves [1](https://stellar.expert/explorer/testnet/tx/5179c240f0b73d07df742bdf423e9b37b8c0c2a6dcd2fc1c5d8615957e3e6afa), [2](https://stellar.expert/explorer/testnet/tx/2ce96cf971aaf5f174f57e129079df69699c6fcdda61cf8531e796975a4dabc9), [3](https://stellar.expert/explorer/testnet/tx/4bd65cef0d0b9c14de16a32201e1f6430420dc4717725f4745e0321e81ece5bf), [4](https://stellar.expert/explorer/testnet/tx/934fa89b74b078d98091722103757b0bfb605164d29176a6e02be925664b325e), [5](https://stellar.expert/explorer/testnet/tx/b1ee991406a62bd84e276864e67b7192862fac7c7e0e42e47f2ab18b130081a3); [dust](https://stellar.expert/explorer/testnet/tx/5035e8d0630f990d84133d858f35a4c63421d2ad423c246cec28903e7aae6234); [rescue](https://stellar.expert/explorer/testnet/tx/3053fabd4cf61bd2e488d31b1d881d5feada46643b75f4267bb99d1b5e10a639).
- In both drills a second key deployed a look-alike: a real Parachute account whose owner is the drill's wallet ([demo](https://stellar.expert/explorer/testnet/tx/83fc4a34223e7e6eb84bf9d8988c7857c31647014a78e700a90ed4ed27503fa7), [TestnetV2](https://stellar.expert/explorer/testnet/tx/5bf8143c9ba011ee8140ed3226ed17a2d229eca4a5dd5eaf8567f6494d894005)). The migrator refused a move into it with NotWalletsAccount (608).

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

| Command | What it does |
|---|---|
| `npm run demo` | The fast crash and recover story, about 2.5 minutes |
| `npm run demo:full` | Same, with a real liquidation fill, about 17 minutes |
| `npm run keeper -- --watch` | Run your own keeper against every protected loan, on both guards |
| `npm run keeper:service` | The same keeper as a service: JSON logs, a heartbeat memo, exits on fatal errors |
| `npm run drill:keeper` | Open a protected loan, drop the price, and check a public keeper rescues it (`-- --pool blend` for Blend's TestnetV2 pool; `deploy/azure/drill-failover.sh` stops one keeper first) |
| `npm run drill:auction` | Rescue a loan during a live liquidation auction |
| `npm run drill:migrate` | Move a plain wallet's Blend loan into a Parachute account and wait for a public keeper to rescue it (`-- --pool blend` for Blend's TestnetV2 pool) |
| `npm run break` | The twelve attacks from [/break](https://sohamjuneja.github.io/parachute/break/), simulated from the command line |
| `npm run setup:break` | Make the two target accounts the attacks aim at ([deployments/break-targets.json](deployments/break-targets.json)) |
| `npm run measure:rescue` | Simulate both rescue types and print resources against network limits (the CPU numbers in [SECURITY.md](SECURITY.md#resource-use)) |
| `npm run web:dev` | The web app locally |
| `npm run web:e2e:mobile` | Check both pages at 390 px for anything that overflows (after `npm run web:build`) |
| `npm run web:gif` | Record `docs/demo.gif` from a live run (needs ffmpeg) |
| `npm run setup:testnet -- --fresh` | Deploy the whole stack yourself: about 7 minutes on a fresh clone (about 4 of them on-chain) |
| `npm test`, `cargo test` | Unit, integration and property tests: about 15 seconds and about 9 minutes from a cold build |
| `npm run verify:wasm` | Rebuild every contract and compare it with what is deployed |
| `npm run mainnet:rescue -- --dry-run` | Mainnet prep: one rescue on Blend's "Fixed v2.1" pool, simulated only ([scripts/mainnet/](scripts/mainnet/README.md)) |
| `npm run ttl` | Extend every entry the keeper depends on to the network's max TTL (`-- --read` only prints `live_until`) |

The demo moves a shared oracle, so a run holds an on-chain lock on it for about 200 seconds. If someone else is mid-run, yours waits and then starts by itself. One holder keeps the lock at most 120 ledgers (about 10 minutes) in total; `npm run demo:full` waits longer than that for its fill, so it lets the oracle go for 12 ledgers and then takes it back.

## Run your own keeper

The guard pays whichever keeper lands a rescue first, from the rescued account's own reserve, and only when its own health check says the loan is under its trigger. A keeper needs no permission and no registration, only a funded key. Today we run two public keepers, but nothing makes them special: if both stop, every protected loan can still be rescued by anyone running the same code.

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

### The public keepers

`npm run keeper:service` runs the same code as a service, the way both public keepers run it:

- it keeps its state in memory only. After a restart it rebuilds it from chain data, scanning events again from each guard's deploy ledger;
- every 2 minutes each keeper pays itself 1 stroop of XLM with the text memo `parachute: watching N`, N counted over both guards (a text memo holds at most 28 bytes). The badge on the demo page and on `/protect` reads each keeper's latest transactions from Horizon: green when both heartbeats are under 6 minutes old, amber when one is, red when neither is. It counts rescues from both guards' `rescue` events under the keeper named in each event;
- 5 minutes after it starts and then once a day it extends the ledger entries it depends on to the network's max TTL with `ExtendFootprintTTL`, restoring any archived one with `RestoreFootprint` first (`packages/core/src/ttl.ts`), and logs each entry's `live_until`. Our own and shared entries (both guards and delegates, their code, the oracles, the SACs, the pools, the demo backstop) are kept near the maximum; a watched account's instance and registration are extended once they are within 30 days of expiry, within a 5 XLM budget per pass ([SECURITY.md](SECURITY.md#keeping-entries-alive));
- it logs one JSON object per line, and exits non-zero on a fatal error (bad key, 60 failed runs in a row, 3 failed heartbeats in a row) so systemd restarts it.

They run on two Azure for Students `Standard_B1s` VMs, in italynorth and malaysiawest, each with its own key and no inbound ports: [deploy/azure/](deploy/azure/README.md) has the scripts, from `create.sh` to `teardown.sh`, with `KEEPER=1` or `KEEPER=2`. Each key reaches its VM only through `az vm run-command` as a protected parameter, into a root-only file. Both watch every loan, the first to send a rescue lands it, and the guard refuses the other's. In the failover drill (2026-12-26, `deploy/azure/drill-failover.sh`) Italy North was stopped and Malaysia West rescued a fresh protected loan 12 seconds after XLM dropped to $0.245, HF 1.0208 to 1.1500, fee 2.1953 PUSD ([fd6b3762](https://stellar.expert/explorer/testnet/tx/fd6b37623bdb164cb83771e41c58f93799651e721ef7acb5455d7ada8cf96a0b)); the reverse drill had Italy North rescue in 12 seconds ([248c64ce](https://stellar.expert/explorer/testnet/tx/248c64ce47d5bf2bae18d4acea9000252dff47613e477f07dc360a76aa110980)). Together they cost about $21 a month from the student credit ([deploy/azure/README.md](deploy/azure/README.md#cost)). Italy North's first TTL pass after the update extended 12 entries in one transaction ([a6620121](https://stellar.expert/explorer/testnet/tx/a6620121a8f76bc896e0e3bfc413b33f860aaf4f0e1968744efacda448645f0f)); the other 28 were already at the maximum, extended by the contracts themselves. [keeper-worker/](keeper-worker/README.md) is an optional Cloudflare Workers alternative with a one-minute cron; it is not deployed and watches only the demo pool's guard.

## Security notes

The full notes, with every test and transaction link, and the three review rounds are in [SECURITY.md](SECURITY.md). In short:

- **A keeper cannot steal.** Your account authorizes, through the delegate, only a repay of your own debt into your own position and one capped fee ([hostile-spender test](contracts/guard/tests/rescue_auth.rs#L309-L338)).
- **A keeper cannot act early.** The guard reads your HF from the pool and the pool's own oracle on-chain, with math that matches Blend to the stroop ([boundary test](contracts/guard/tests/blend_spike.rs#L294-L316)).
- **Fees are capped.** At most 2% of the smaller of the amount and your debt, and your trigger, target and cap are bounded on-chain.
- **Strangers cannot run up the keeper's costs.** It keeps alive only accounts running our account wasm, extends them only within 30 days of expiry, and spends at most 5 XLM per daily pass on them.
- **The demo oracle is the weak spot, on purpose.** Anyone holding its lock can move testnet prices, and an attacker rotating keys can hold that lock; this affects only the demo pool, never Parachute's contracts ([details](SECURITY.md#b3-the-lock-and-key-rotation)).

A normal rescue uses about 16 million CPU instructions, 4.0% of the limit (`npm run measure:rescue`).

## Testnet deployment

Run `b09d84c2780d723c`, deployed 2026-12-23. On 2026-12-24 the security fixes redeployed the guard, the rescue delegate and the demo accounts, and upgraded the demo oracle in place with its admin `upgrade` ([2a517fc1](https://stellar.expert/explorer/testnet/tx/2a517fc13b3638e95dc3848114a4c3c6e6b5f9637db00d0deb0a6102fba6bece)), keeping the pool, backstop and assets. Source: [deployments/testnet.json](deployments/testnet.json).

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard | [`CA6PJV54ER3EERAHDHTHTM73XEGNVQ5XVOWY3DRTRC34BNA53Y5A3KDK`](https://stellar.expert/explorer/testnet/contract/CA6PJV54ER3EERAHDHTHTM73XEGNVQ5XVOWY3DRTRC34BNA53Y5A3KDK) |
| rescue_delegate | Parachute rescue delegate | [`CC5575PKPDBHD36V3VI5EAOYEHCIG67WEMOVR3W3L6QNZZZRN5SHR2JV`](https://stellar.expert/explorer/testnet/contract/CC5575PKPDBHD36V3VI5EAOYEHCIG67WEMOVR3W3L6QNZZZRN5SHR2JV) |
| account | Parachute account, one per user | wasm `339a55478fa8947171cc0432672532f48bec62eafbf537ff792990bfa6c38299` |
| migrator | Moves a wallet's Blend loan into a Parachute account | [`CBRNMK5KSDWYYHAQN26VSBYJ4EPJ4AISRZNJBGWPPOJICBKHGWHSGSLA`](https://stellar.expert/explorer/testnet/contract/CBRNMK5KSDWYYHAQN26VSBYJ4EPJ4AISRZNJBGWPPOJICBKHGWHSGSLA) |
| pool | Blend v2.1 pool (our deployment) | [`CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA`](https://stellar.expert/explorer/testnet/contract/CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA) |
| pool_factory | Blend v2.1 pool factory (our deployment) | [`CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW`](https://stellar.expert/explorer/testnet/contract/CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW) |
| backstop | Blend v2.1 backstop (our deployment) | [`CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4`](https://stellar.expert/explorer/testnet/contract/CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4) |
| demo_oracle | Demo SEP-40 oracle | [`CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ`](https://stellar.expert/explorer/testnet/contract/CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ) |
| mock_comet | Mock backstop LP token | [`CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N`](https://stellar.expert/explorer/testnet/contract/CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N) |
| PUSD | Test debt asset (SAC) | [`CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2`](https://stellar.expert/explorer/testnet/contract/CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2) |
| PBLND | Test BLND (SAC) | [`CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV`](https://stellar.expert/explorer/testnet/contract/CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV) |

On Blend's own TestnetV2 pool ([blend-utils testnet.contracts.json](https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/testnet.contracts.json)), a second guard and delegate built from the same code:

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard for TestnetV2 | [`CAAV7SJK3S2DND72OKTKON2LFFEZZAEAJ25U6EG2HILHYSP2UEB3OE4P`](https://stellar.expert/explorer/testnet/contract/CAAV7SJK3S2DND72OKTKON2LFFEZZAEAJ25U6EG2HILHYSP2UEB3OE4P) |
| rescue_delegate | Parachute rescue delegate for TestnetV2 | [`CBW6BRLVHYAAUFYTGLW3TOS6BY3XBOHMT55Z7SACBNLQWG62B64IPDPW`](https://stellar.expert/explorer/testnet/contract/CBW6BRLVHYAAUFYTGLW3TOS6BY3XBOHMT55Z7SACBNLQWG62B64IPDPW) |
| migrator | Migrator for TestnetV2 | [`CALLIIRAWNEZMARNYJ4LO7CI44CEP5RLZPMBX37IAMUZTZDVH4ODPH26`](https://stellar.expert/explorer/testnet/contract/CALLIIRAWNEZMARNYJ4LO7CI44CEP5RLZPMBX37IAMUZTZDVH4ODPH26) |
| pool | Blend TestnetV2 pool | [`CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |

To check that the deployed code is this code: `npm run verify:wasm`.

## Mainnet readiness

We chose testnet for the hackathon, but we checked how far mainnet is. We test against Blend v2.1 itself: Blend's mainnet pool "Fixed v2.1" (`CBAKAZUE`), its backstop and its factory run the wasm we test against, byte for byte: pool `a41fc53d`, backstop `c1f4502a`, factory `31328050` ([which Blend](#which-blend)).

We fetched those exact files into [vendor/blend-v2.1/](vendor/blend-v2.1/SOURCES.md), and the whole guard test suite passes against them, including the one-stroop HF boundary (`cargo test -p guard --features blend-mainnet`). Mainnet would use the same guard, delegate and account wasm as testnet (`3036a348`, `066e34ce`, `339a5547`).

A dry run on mainnet simulates the three uploads at about 60.5 XLM and projects about 96 XLM in total. Almost all of that is rent for keeping the code on chain for 120 days and then extending it. Nothing was sent. Details and the script: [scripts/mainnet/README.md](scripts/mainnet/README.md).

## What comes next

- Support OpenZeppelin smart accounts and passkeys as a module, so any Stellar smart wallet can offer protection without our account contract
- A second rescue action: add collateral instead of repaying
- Rescue with no reserve: flash-borrow the debt asset, repay, withdraw collateral, swap and settle in one transaction ([Blend flash loans](https://github.com/blend-capital/blend-contracts-v2/blob/c19abee5b9be4f49e0cda9057e87d343e5dcc095/pool/src/contract.rs#L484-L494))
- A keeper set with more than one operator, and fee data from real competition
- An audit, then mainnet

## Repository

| Path | What |
|---|---|
| `contracts/` | account, guard, rescue_delegate, migrator, and the demo oracle and comet mocks, in Rust |
| `packages/core/` | Health and auction math, the rescue builder, the keeper, shared by the CLI and the web app |
| `keeper/`, `scripts/` | CLI keeper, liquidator, setup and demo |
| `deploy/azure/` | The two public keepers' VMs (`KEEPER=1` or `2`): create, set the key, status, stop and start, failover drill, update, teardown |
| `keeper-worker/` | An optional Cloudflare Workers alternative for the keeper (not deployed) |
| `web/` | The web app (Vite and React) |
| `research/` | Blend mainnet liquidation data and how it was pulled |
| `vendor/blend/` | Blend's release wasm (tag `v2.0.0`, the code Blend v2.1 runs) and sources |
| `deployments/`, `docs/` | Addresses, evidence and screenshots |

Built during Stellar Hacks: Full Orbit (December 2026) by Soham Juneja. Every line of Parachute's own code was written during the submission period, with Claude Code as a pair. Parachute's code is MIT. vendor/blend holds Script3's unmodified Blend release wasm (tag `v2.0.0`, the code Blend v2.1 runs) under its own license (see vendor/blend/SOURCES.md). Not affiliated with the Stellar Development Foundation or Script3.
