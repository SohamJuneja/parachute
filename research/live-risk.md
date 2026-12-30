# Live liquidation risk on Blend's mainnet pool Fixed v2.1

Question: right now, how many open loans on Blend's mainnet pool "Fixed v2.1" (`CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO`) sit near liquidation, and how much debt do they hold?

## Snapshot: ledger 66,240,156, 2026-12-28 21:11:10 UTC

| | loans | debt (USD) |
|---|---|---|
| open loans found | 12 | $23,824,956 |
| under HF 1.10 | 0 | $0 |
| under HF 1.05 | 0 | $0 |
| under HF 1.00 | 0 | $0 |

- The lowest health factors found were 1.1713 ($15 of debt), 1.2198 ($2,754), 1.3427 ($954), 1.4169 ($757) and 1.4220 ($58,902).
- The pool's whole debt, summed from each reserve's dToken supply, was $23,916,130, so the loans found hold 99.6% of it. $91,174 of debt belongs to borrowers who did not touch the pool in the event window, and their health factors are unknown.
- The oracle was `CCVTVW2C…POATS`, with base `Other("USD")` and 7 decimals. It priced XLM at $0.1104, USDC at $0.9999 and the third reserve (`CDTKPWPL…BQLV`) at $1.0666, all at 21:10:00 UTC.
- Who borrows: 10 of the 12 are G accounts. Those 10 hold all but $27 of the debt, and one of them alone holds $23,759,642 (99.7%) at HF 2.31. The other 2 are C contracts with $15 and $12 of debt. Neither contract's wasm (`2aaffc33`, `f50af345`) matches a vault or strategy hash DeFindex publishes (paltalabs/defindex `public/mainnet.contracts.json` at `a0fcabf`: vault `ae3409a4`, strategy `11329c24`), so both count as plain contracts. `f50af345` calls itself "Etesia Vault" (`name()`), which this check cannot confirm.
- Raw output: [live-risk.json](live-risk.json), with every borrower in `borrowers`.

**This is a lower bound on the number of loans.** Stellar RPC keeps only about 7 days of events. The public RPC used here reported `ledgerRetentionWindow` 120,960 ledgers, and the scan ran from ledger 66,118,996 (2026-12-21 20:52 UTC) to the latest ledger. A loan opened before that window and not touched since is not found. The debt check above bounds what was missed (about 0.4% of the pool's debt), but not how close to liquidation those loans are.

It is also a snapshot, and health factors move with prices. The same 7 days held 4 user-liquidation fills (auction type 0) on 2 borrowers: two on 2026-12-24 at 11:25 and 12:10 UTC, and two on 2026-12-28 at 08:35 UTC, about 12 hours before the snapshot (tx `2cc36670`, `da904351`, `5d92c94a`, `d361acf0`, all in [live-risk.json](live-risk.json)). Before that, the pool had 9 fills on 7 borrowers between 2026-11-05 and 2026-12-20 ([blend_mainnet_liquidations.csv](blend_mainnet_liquidations.csv), from the Hubble run in [README.md](README.md)). The window also had 29 interest auctions (type 2), which are not liquidations.

## Reproduce

```
npm run live-risk                      # writes research/live-risk.json
npm run live-risk -- --pool C... --out some.json
npm run live-risk -- --oracle          # only the pool's oracle against Stellar's oracle providers; writes nothing
MAINNET_RPC_URL=https://... npm run live-risk
```

The script is read-only. It uses one free public RPC (default `https://soroban-rpc.mainnet.stellar.gateway.fm`, listed at https://developers.stellar.org/docs/data/apis/rpc/providers). Every contract read is a simulation, so it signs and sends nothing. There is no BigQuery and no key. A run took about 30 s.

## Method

1. **Find the borrowers from the pool's events** (`getEvents`, contract filter on the pool), over `getHealth.oldestLedger + 20` to `latestLedger`. Blend v2.0.0 names the user in topic 2 of `supply`, `withdraw`, `supply_collateral`, `withdraw_collateral`, `borrow`, `repay` and `flash_loan` (blend-contracts-v2 `pool/src/events.rs:185-303`, tag v2.0.0). It also names the user in topic 2 of `new_auction`, `fill_auction` and `delete_auction`, and in topic 1 of `bad_debt` (`events.rs:157-160, 329-374`). A fill's filler (data[0]) is kept too. The scan saw 14,159 events naming 68 addresses. Auctions are counted by type: 0 user liquidation, 1 bad debt, 2 interest (`pool/src/auctions/auction.rs:18-23`).
   - The pool runs the v2.0.0 release wasm: the mainnet v2.1 deployment is byte-identical ([vendor/blend-v2.1/SOURCES.md](../vendor/blend-v2.1/SOURCES.md)).
   - Paging: this RPC scans at most about 10,000 ledgers per request, so a short page does not mean the end. The script asks for 5,000-ledger ranges and, within each range, follows the cursor until its ledger (the TOID's high 32 bits) reaches the range's end.
2. **Read each address's positions** with `get_positions` (simulated).
3. **Read the market after the positions:**
   - `get_reserve_list`, then `get_reserve` for each asset. It returns b_rate and d_rate accrued to the current ledger (`pool/src/contract.rs:443-446`).
   - The pool's oracle from `get_config`, its `decimals()`, and `lastprice(Asset::Stellar(asset))` for each reserve. These are the reads Blend's own health check makes (`pool/src/pool/pool.rs:102-131`).
4. **Compute each health factor** with `packages/core/src/blend-health.ts`, which follows `pool/src/pool/health_factor.rs:27-84` and `reserve.rs:174-204` step for step, with the same rounding:
   - effective collateral = floor(floor(b × b_rate) × c_factor), then × price (floor);
   - effective liability = ceil(ceil(d × d_rate) / l_factor), then × price (ceil);
   - HF = floor(collateral_base / liability_base).

   It is the TypeScript twin of the guard's `contracts/guard/src/health.rs`, and its tests include that file's spike vector (`blend-health.test.ts`).
   - "Debt" is liability_raw: what the borrower owes at the oracle price, before l_factor.
   - The pool's total debt is Σ ceil(d_supply × d_rate) × price over the reserves.

5. **Compare the pool's oracle with the market** (added 2026-12-30, so not in the snapshot above): its XLM and USDC prices against the median of Reflector, RedStone and Chainlink ([packages/core/src/oracle-check.ts](../packages/core/src/oracle-check.ts), [README](../README.md#oracle-check)). EURC is listed as not checked.

## Limits

- **Event window:** about 7 days, as above. Hubble (BigQuery) would cover the full history, but it was not used here (no query, nothing billed).
- **Timing:** positions, rates and prices are read across a few ledgers, not in one (66,240,154 to 66,240,156 in this run). A position can change between its read and the market read. The snapshot ledger is the one after the last read.
- **Accounts that hold nothing:** an address whose loan was fully repaid or liquidated in the window shows no liability and is not counted.
