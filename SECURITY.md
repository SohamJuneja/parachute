# Security

Parachute runs on testnet with test money. It has not been audited. The review below was done in three rounds, none of them a human audit, so please do not put real funds behind this code as it is.

To report a problem, open an issue on this repository. There is nothing of value at stake on testnet, so public reports are fine.

## What was reviewed and what changed

| Round | Date | What it found and what we changed | Commits |
|---|---|---|---|
| 1 | 2026-12-25 | Entries could expire under a loan; a one-stroop donation could make a capped rescue fail; register took any trigger, target and cap; the guard took its oracle as an argument; the fee was charged on the amount sent even when it was more than the debt; one run could hold the demo oracle forever. All fixed in the contracts, then one redeploy. | [963a441](https://github.com/SohamJuneja/parachute/commit/963a441), [71688f2](https://github.com/SohamJuneja/parachute/commit/71688f2) |
| 2 | 2026-12-26 | The public keeper would pay rent for any contract registered with the guard; one failed TTL transaction stopped the whole pass; a restore loop had no bound; keeper stats counted the amount sent, not what Blend repaid; a stuck demo lock had no way out. Fixed in the keeper and the demo oracle. | [c859d6e](https://github.com/SohamJuneja/parachute/commit/c859d6e), [3366fb8](https://github.com/SohamJuneja/parachute/commit/3366fb8) |
| 3 | 2026-12-26 | The TTL pass extended registrations in insertion order, so cheap sybils could crowd out a real user; a new account could wait many runs for its first health check; the demo oracle priced any asset; the oracle's forced cooldown failed below ledger 120. Fixed in the keeper and the demo oracle. | [9b2a5c9](https://github.com/SohamJuneja/parachute/commit/9b2a5c9) |

The guard, rescue delegate and account wasm have not changed since round 1 (`3036a348`, `066e34ce`, `339a5547`; `npm run verify:wasm` checks the deployed code against a fresh build).

## The rules a rescue cannot break

- **A keeper cannot steal.** The only things your account will authorize through the delegate are a repay of your own debt into your own position and one capped fee. A refund from an over-repay goes back to your account. The delegate also checks that `from`, `spender` and `to` are all your account: if a hostile account tried to be the spender, Blend would ask for both accounts' authorization, and the delegate refuses any call where they differ. The attack is tested in [rescue_auth.rs:309-338](contracts/guard/tests/rescue_auth.rs#L309-L338), along with the keeper as `to` or as `spender` just above it.
- **A keeper cannot act early.** The guard reads your HF on-chain before arming anything, with a Rust mirror of Blend's math. The mirror agrees with Blend to the stroop: the largest borrow it allows is exactly the one Blend accepts, and one stroop more is rejected ([blend_spike.rs:294-316](contracts/guard/tests/blend_spike.rs#L294-L316)). The same test passes against the wasm of Blend's mainnet pool (`cargo test -p guard --features blend-mainnet`).
- **The oracle is the pool's, read on-chain.** The guard's constructor reads `pool.get_config().oracle` and stores it, so there is no oracle argument to get wrong, and `npm run verify:wasm` checks both guards against their pools again.
- **Manipulating the oracle to farm fees does not pay.** The guard prices with the oracle Blend liquidates on, deliberately: if Blend would treat that price as real, a rescue is the right response. A rescue only repays your own debt, and the fee is capped at 2% of the smaller of the amount and your debt (`RescueReport.repaid` is what Blend actually repaid: debt before minus debt after), far below the cost of moving a real price.
- **Settings are bounded on-chain.** `register` refuses a trigger at or below 1.0000100 (Blend's floor) or above 1.5, a target at or below the trigger or above 2.0, and a cap at or below zero, with `TriggerOutOfRange` (323), `TargetOutOfRange` (324) and `CapNotPositive` (325). The page's own limits (trigger 1.02 to 1.20, target up to 1.50) sit inside them.
- **The cap is per rescue, not per episode.** A long fall can trigger one rescue after another, each up to the cap, until the reserve runs out. The stress test on the page shows how many rescues the reserve covers.
- **A donation cannot block a rescue.** When a rescue is limited by your reserve or your cap, the guard accepts any amount from max - max(max / 1000, 1 stroop) up to max, so a stranger who sends your account a stroop (or 0.05%) of the debt asset between a keeper's quote and its inclusion does not make the rescue fail. A larger donation (1% in our test) still makes the keeper rebuild the rescue, costs the donor that money, and leaves it in your account.
- **Pause** stops every rescue until you resume.
- Error codes are listed in [packages/core/src/errors.ts](packages/core/src/errors.ts) and decoded by name everywhere.

## Keeping entries alive

- **Entries stay alive as long as the protocol is used or maintained.** On Stellar every contract instance, code and persistent entry has a TTL and is archived when it runs out ([state archival](https://developers.stellar.org/docs/learn/fundamentals/contract-development/storage/state-archival)). On every register and rescue the guard extends its own instance and code, your registration, and your account's and the delegate's code; the delegate extends its instance when armed; your account extends its own on every owner call and authorization. Each extends to the network's maximum (testnet's `maxEntryTtl` is 3,110,400 ledgers, about 180 days) once an entry is a week below it, so most rescues pay no rent. Each public keeper also extends everything it depends on once a day, and restores anything archived first (`npm run ttl` runs the same pass once); for an OpenZeppelin smart account's rules, only once its owner has paid them past 30 days (below). If nobody touched an entry and nobody ran the pass for about 180 days, it would be archived; anyone can then restore it by paying the rent.
- **The daily pass, measured.** Each pass runs `ExtendFootprintTTL`, restoring any archived entry with `RestoreFootprint` first (`packages/core/src/ttl.ts`), and logs each entry's `live_until`; `npm run ttl -- --read` prints them without sending anything. Italy North's first pass after the TTL update extended 12 entries in one transaction ([a6620121](https://stellar.expert/explorer/testnet/tx/a6620121a8f76bc896e0e3bfc413b33f860aaf4f0e1968744efacda448645f0f)); the other 28 were already at the maximum, extended by the contracts themselves.
- **If the daily TTL pass stops for a week, the next rescue pays the rent.** The contracts' own extensions start only once an entry is a week below the maximum. So if both public keepers' daily passes stop for a week, the next rescue extends the guard, delegate and account entries itself, and its network fee includes that rent. Our keepers skip any rescue whose fee is under 1.5 times its network fee, so small rescues wait until someone runs the pass (`npm run ttl`, open to anyone with a funded key) or a larger rescue pays the rent. Large rescues still go through.
- **What strangers can make the keeper spend is bounded.** Anyone can register a contract with the guard, so the public keepers watch, and keep alive, only accounts whose instance runs our account wasm (`wasm.account` in [deployments/testnet.json](deployments/testnet.json)), or the known OpenZeppelin smart-account wasm (`wasm.oz_account`) with the Parachute policy's two rules installed, as the guard pair's policy (`oz_policy`) reports them. Anything else is ignored and logged once. An OpenZeppelin account without the policy's rules is logged once and read again at most once a day, one simulation each ([oz-keeper.test.ts](packages/core/src/oz-keeper.test.ts)). For an accepted OpenZeppelin account the watched entries also include its two rule entries and the policy entries they name, and its state with the policy. OpenZeppelin extends those rule and policy entries only when they are read, and then only to 30 days ([mod.rs:570-571](https://github.com/OpenZeppelin/stellar-contracts/blob/ddc327eb92d63709436da3a8455f641c2d5476c5/packages/accounts/src/smart_account/mod.rs#L570-L571)), so a keeper takes such an account into its upkeep only after the owner has paid them past 30 days. /protect, `drill:oz` and `setup:break -- --oz` do that with one `ExtendFootprintTTL` right after adding the rules (`ozExtendRules` in [oz-protect.ts](packages/core/src/oz-protect.ts)); until then the keeper pays nothing for the account. Each TTL pass extends our own contracts and the shared ones (pool, oracle, SACs, code) first, in their own transactions. It then extends a watched account's entries only once they are within 30 days of expiry (an accepted OpenZeppelin account's rule and policy entries within 60, so they stay past the 30 days the keeper asks for before it takes them on, and a restarted keeper takes them on again), lowest live_until first, so a thousand registrations at the maximum TTL cost nothing and a real account close to expiry goes ahead of them ([keeper-drain.test.ts](packages/core/src/keeper-drain.test.ts), the C1 tests). Those extends stop at a rent budget of 5 XLM per pass (`TTL_RENT_BUDGET_XLM`; our own entries are outside it), and the rest wait for the next pass. Each keeper runs one pass a day, plus one 5 minutes after each restart, so in practice strangers can cost each of them about 5 XLM a day. An entry one keeper has just extended is no longer within 30 days of expiry, so the other's pass usually finds nothing to pay for. Each transaction has its own error handling, so one failure does not stop the rest. A rescue's restore of archived entries is tried at most twice.
- **New accounts are checked quickly.** Health checks are capped per run (300 by default, `HEALTH_CHECKS_PER_RUN`) and go least recently checked first, with never-checked accounts ahead of all others. A new registration is checked in the first run after it is found, however many accounts are watched, unless more than 300 new accounts arrive between two runs; then they go in the order they were found ([keeper-state.test.ts](packages/core/src/keeper-state.test.ts)).
- For rescues the keeper submitted, its stats use what Blend repaid (`RescueReport.repaid`); a rescue known only from its event shows the amount sent.
- **Old deployments expire and are not watched.** Only the contracts in [deployments/testnet.json](deployments/testnet.json) are watched and kept alive. Earlier testnet deployments are not: the guard and delegate replaced on 2026-12-24 (`CAXVJ5UR...`, `CCUGRKXO...`) live until about 30 December 2026 and the run before them (`CCZCQITG...`) until about 29 December, after which they are archived. Accounts registered with those guards get no rescues from the public keepers.

### What a stranger can cost a public keeper

Anyone can register a loan on the guard and point it at the public keepers, so we limit what a stranger can cost them. Rent for registered accounts is capped at 5 XLM per keeper per day (TTL_RENT_BUDGET_XLM). The keeper only starts paying rent for an OpenZeppelin smart account once its owner has extended the Parachute rule entries past 30 days. Those rules must be exactly ours: no signers, and no policy but the Parachute policy. A stranger can make a keeper do bounded free work: at most 8 policy reads per pool each run, inside a fixed request budget per run, and those reads happen after that run's rescues. A stranger can also cost a keeper the network fee of a rescue that passes simulation and then fails on chain, which needs a real loan under its trigger. After each such failure that account waits 1 hour, doubling up to a day, but only when the failure came from the account itself, from a policy, or with no error code. When the guard refuses because the loan or the price moved before the transaction landed (another keeper got there first, nothing was left to repay, or the price changed), the keeper tries again next run. Anyone's rescue of the account ends the wait. A stranger cannot use a keeper to move a borrower's funds, raise a fee above the guard's curve, delay a due rescue or a restarted keeper's discovery with accounts that carry none or only one of the two rules, or get a rescue sent to an account that has gained a signer, a second policy or different code, because the keeper reads all of that again before every rescue.

## The demo oracle (testnet only)

None of this applies to a pool with a real oracle. Parachute's own contracts have no lock and read whatever oracle the pool uses.

- **The demo oracle can be farmed.** Anyone holding the demo oracle's lock may set any price, so on testnet someone can push XLM down and then collect rescue fees on demo loans as a keeper. Each fee is still at most 2% of a repay of the loan's own debt. One holder keeps the lock at most 120 ledgers in total, renewals included, and then the oracle is free for others for at least 12. Prices can be set only for the pool's two reserve assets, XLM and PUSD, which are also the only assets the demo prices; any other asset gets `UnknownAsset` (406). The admin sets the list with `set_assets` (`npm run oracle:set-assets`).
- <a id="b3-the-lock-and-key-rotation"></a>**A stuck demo lock can be cleared, but not kept from a determined attacker.** The demo oracle's admin can call `force_release`, which frees the lock at once and puts its holder in the 12-ledger cooldown, so that one key cannot take it straight back (`npm run oracle:force-release`, admin key only). The cooldown is stored as its end ledger, so it holds at any ledger sequence (an earlier version computed it as `ledger - 120`, which floored at 0 below ledger 120). Plainly: the lock is permissionless, so an attacker who rotates keys can hold it, since the cap and the cooldown are per key. `force_release` only helps if an honest run takes the lock in the next ledger; otherwise the attacker's next key takes it first. This affects only the demo pool and its demo oracle, never Parachute's contracts: the guard, delegate and account have no lock and read whatever oracle the pool uses.
- **The demo oracle is upgraded in place.** The pool fixes its oracle address at creation, so the admin swaps the oracle's code with `upgrade` (`npm run oracle:upgrade`, which also sets the asset list). Current code `d8ff3e74` (asset list and the cooldown fix): upgrade [96fda87a](https://stellar.expert/explorer/testnet/tx/96fda87ae3ade636212fa57d678b0c5e643b39d95d43011f56e698f6640b8700), upload [bff8349b](https://stellar.expert/explorer/testnet/tx/bff8349b5db698a0b1953bb6bc2591dd14c392c6438e56b780c945dab674a132), asset list [8f32a482](https://stellar.expert/explorer/testnet/tx/8f32a48289e682b085f00040b843d937bb79f07a9e00702be776b260d6145e6d). Before that, `c37c5468` added `force_release` ([154c23d1](https://stellar.expert/explorer/testnet/tx/154c23d1125b4e1bbe07c2806e3b23b37f1545c07f873c359919eeea6452ae2d)). The pool, guard, delegate and accounts are unchanged.

## Against SDF's DeFi security standards

SDF's [Stellar DeFi Security Standards and Best Practices](https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices) (Justin Rice) sets out what a DeFi protocol on Stellar that touches user funds should have. Here is where Parachute stands on each item, in the post's order. "Not done" means not done; "does not apply" says why. Most of the post is about protocols that hold pooled funds; Parachute holds none (each reserve sits in the borrower's own account), and it runs on testnet with test money.

**Audits**

| SDF item | Status | Parachute |
|---|---|---|
| A completed audit before material user funds | Not done | No audit. We take no real funds: testnet only. |
| Audit-to-deployment parity | Partly | No audit to match, but the deployed code is checked against this repository: `npm run verify:wasm` rebuilds every contract and compares it with [wasm/SHA256SUMS](wasm/SHA256SUMS) and with what is deployed ([scripts/verify-wasm.ts](scripts/verify-wasm.ts)); CI rebuilds and compares on every push ([contracts.yml:79](.github/workflows/contracts.yml#L79)). |
| Audit cadence tied to change | Not done | No audits. The guard, delegate and account wasm have not changed since review round 1 (above). |
| Say so clearly when there is no audit | Done | The README's first lines and this file's first paragraph. |

**Disclosure and bug bounties**

| SDF item | Status | Parachute |
|---|---|---|
| A published vulnerability disclosure policy | Partly | Reports go to this repository's issues (top of this file). There is no written scope, response time or safe-harbour promise. |
| A standing bug bounty | Not done | Nothing of value is at stake on testnet. [/break](https://sohamjuneja.github.io/parachute/break/) invites attacks in simulation instead. |
| Triage with committed timelines | Not done | |

**Risk posture**

| SDF item | Status | Parachute |
|---|---|---|
| Written risk procedures, with a risk appetite | Partly | The rules a rescue cannot break, and the known limits, are written down here and in the README's [Limits](README.md#limits). There is no risk appetite statement. |
| Vendor and partner risk | Partly | The dependencies are Blend's pool, the pool's oracle, Stellar RPC and Horizon, two Azure VMs and Telegram (alerts only). What a wrong oracle means is written above (a rescue prices with the pool's oracle, deliberately), and so is what happens if the keepers stop ([Keeping entries alive](#keeping-entries-alive)). There is no first-hour response plan per dependency. |
| Security procedures for the team | Partly | Keys live in a gitignored `.keys/`, and CI greps every tracked file for secret seeds ([pages.yml:23](.github/workflows/pages.yml#L23), `npm run scan:secrets`). Each keeper key reaches its VM only through `az vm run-command`, into a root-only file, with no inbound ports ([deploy/azure/README.md](deploy/azure/README.md)). No multisig and no hardware wallets: every key is a single testnet key. |
| Independent attestation (SOC 1 or 2) at scale | Does not apply | Not at scale. |

**Economic risk**

| SDF item | Status | Parachute |
|---|---|---|
| Stress testing and scenario modeling | Done, for the borrower | The stress model shows how many rescues a reserve covers in a long fall ([stress.test.ts](packages/core/src/stress.test.ts)), replayed against the guard and Blend's pool wasm (`stress_model_matches_guard_and_blend` in [rescue_auth.rs](contracts/guard/tests/rescue_auth.rs)). Property tests run random crashes, auctions and rescue inputs against Blend's real wasm ([properties.rs](contracts/guard/tests/properties.rs)). The backtest replays 243 mainnet liquidation fills ([research/backtest.md](research/backtest.md)). |
| Concentration limits | Does not apply | Parachute pools nothing. Exposure limits on the pool are Blend's. |
| Liquidation simulations | Partly | `npm run drill:auction` rescues a loan during a real Blend liquidation auction, and the research covers every user-liquidation fill on Blend's mainnet pools ([research/README.md](research/README.md)). We do not simulate liquidations at scale; they are Blend's. |
| Oracle manipulation modeling | Partly | Argued, not modeled in numbers: moving the price to farm rescue fees earns at most 2% of a repay of the borrower's own debt, far below the cost of moving a real price (above). On the demo pool the oracle is ours and can be moved by design. |
| A review process for parameter changes | Does not apply | The contracts have no protocol parameters to change. The only settings are each borrower's trigger, target and cap, set by the owner and bounded on-chain ([guard/src/lib.rs:303](contracts/guard/src/lib.rs#L303)). |

**Financial resilience**

| SDF item | Status | Parachute |
|---|---|---|
| A capital buffer of about 5% of user liabilities | Does not apply | Parachute holds no user liabilities. |
| Insurance | Not done | |

**Infrastructure**

| SDF item | Status | Parachute |
|---|---|---|
| Oracle guards: deviation checks, time-weighted prices, several sources, circuit breakers | A warning only, on purpose | The guard prices with the pool's own oracle, read from the pool on-chain ([guard/src/lib.rs:288](contracts/guard/src/lib.rs#L288)), so it rescues on the price Blend would liquidate on. A separate feed could disagree with the pool and rescue too late or too early. The pool's choice of oracle is the borrower's real risk, so /protect and the Telegram alerts compare its XLM and USDC prices with the median of Reflector, RedStone and Chainlink and warn when one is more than 5% off ([README](README.md#oracle-check)). Nothing on-chain acts on that comparison. |
| Bridges and cross-chain logic | Does not apply | No bridges. |
| Admin keys: multisig, hardware storage, rehearsed procedures | Done by having none | The guard, rescue delegate, account, migrator and OpenZeppelin policy have no admin and no upgrade function; a change means a fresh deploy ([guard/src/lib.rs:287-364](contracts/guard/src/lib.rs#L287-L364) lists every guard entry point). The only admin key is the testnet demo oracle's, a single key that can set its asset list, free its lock and upgrade it ([demo_oracle/src/lib.rs:215-333](contracts/mocks/demo_oracle/src/lib.rs#L215-L333)). |
| Circuit breakers and emergency pauses | Partly | Each owner can pause rescues on their own account ([account/src/lib.rs:103](contracts/account/src/lib.rs#L103), tested in [account/src/test.rs:285](contracts/account/src/test.rs#L285); OpenZeppelin accounts through the policy, [oz/policy/src/lib.rs:246](contracts/oz/policy/src/lib.rs#L246), tested in [oz_account.rs:424](contracts/guard/tests/oz_account.rs#L424)). There is no global pause: nobody can stop all rescues at once. |

**Governance and upgrades**

| SDF item | Status | Parachute |
|---|---|---|
| Public documentation of every privileged role | Done | The admin-keys row above: the demo oracle's admin is the only one, and each account's owner holds pause for that account alone. |
| Multisig with distributed signers, and signer rotation | Not done | Applies only to the demo oracle's single key. |
| Timelocks on non-urgent privileged changes | Does not apply | Nothing in Parachute's contracts can be changed. The demo oracle has no timelock. |
| Clearly scoped emergency powers | Done | Pause stops rescues on one account, at its owner's request. The demo oracle's `force_release` only frees the lock. |
| Quorum and governance-attack defences | Does not apply | No on-chain governance. |

**Incident response**

| SDF item | Status | Parachute |
|---|---|---|
| Real-time on-chain monitoring and alerting | Partly | Each keeper posts a heartbeat every 2 minutes and the site shows a status badge from it ([heartbeat.ts](packages/core/src/heartbeat.ts)). Borrowers can get Telegram alerts on a rescue, an HF near the trigger, a low reserve or a long pause ([README](README.md#alerts)). Nobody is on call, and nothing watches the contracts for anomalies. |
| A named incident lead and escalation path | Not done | |
| A preliminary report within about 48 hours | Not done | No commitment written; no incident so far. |
| A full post-mortem | Not done as a policy | Each review finding and its fix is recorded in the table at the top of this file. |
| Cooperation with analytics firms and law enforcement | Not done | |
| A user restitution plan | Not done | Nothing of value is at stake on testnet. |

**User transparency** (SDF asks for one public risk page; this file is ours)

| SDF item | Status | Parachute |
|---|---|---|
| Audit history | Done | No audits; the review rounds are in the table at the top. |
| Known risks and current limitations | Done | [Limits](README.md#limits), and the sections above. |
| Privileged roles and upgrade paths | Done | The admin-keys row above. |
| External dependencies, and what each being wrong means | Partly | The vendor row above. Not every dependency has a written failure case. |
| Financial backstops | Done | None, as stated above. |
| Incident history | Done | No incidents. |

SDF also asks decentralized protocols for safeguards that do not depend on someone being on call. Parachute's rules are checked on-chain on every rescue, whoever sends it, and anyone may run a keeper. Liveness still depends on someone running one, and today that is our two.

## Resource use

Measured on testnet by simulation (`npm run measure:rescue`, [scripts/measure-rescue.ts](scripts/measure-rescue.ts)): a normal rescue uses about 16.8 million CPU instructions (4.2% of the limit) and 26 footprint entries. A rescue during an auction uses about 19.7 million (4.9%). Measured 2027-01-01.
