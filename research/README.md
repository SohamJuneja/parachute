# Blend mainnet liquidation fills

Goal: every user-liquidation auction (type 0) filled on Blend v2 and v2.1 mainnet pools.

For the open loans on the v2.1 pool right now and how close they are to liquidation, see [live-risk.md](live-risk.md) (`npm run live-risk`, RPC only).

**2026-12-22, Hubble (BigQuery): 449 type-0 fills of 331 auctions, 2025-05-15 to 2026-12-20 UTC.** "Hubble history" below has the method, the numbers and every job's bytes billed. `blend_mainnet_liquidations.csv` holds those fills.

2026-12-18, RPC only: the 7-day RPC window held zero type-0 events. That run is kept below as written ("RPC window").

## RPC window (2026-12-18)

### Reproduce

```
node research/blend_liquidations.ts [mainnet-rpc-url]
```

Defaults to `https://soroban-rpc.mainnet.stellar.gateway.fm`, a public mainnet RPC listed on the providers page (https://developers.stellar.org/docs/data/apis/rpc/providers). The script only reads, needs no keys and sends no transactions. It writes:

- `raw_auction_events.json`: scan parameters, a per-contract event summary, and every decoded auction event from Blend v2 pools.
- `blend_mainnet_liquidations.csv`: one row per type-0 fill (running it again overwrites the Hubble CSV, so point it elsewhere). The columns are pool, pool_version, user, filler, auction_block, fill_ledger, k, fill_percent, lot_btokens, bid_dtokens, closed_at and tx.

### Query (RPC getEvents)

- The scan covers `getHealth.oldestLedger + 10` through `latestLedger`. The 10-ledger margin keeps the start inside the window while the oldest ledger moves.
- It uses three filters, `type: contract`, with topics `[Symbol(name), *, *]` for `name` in `new_auction`, `fill_auction` and `delete_auction`.
- Pagination follows the cursor until it passes `latestLedger`. One request scans at most 10,000 ledgers on these providers: a cursor's high 32 bits are its ledger, and the first response stopped at start + 9,999 with only 1 event. So a short page does not mean the scan has finished.
- Each emitting contract is kept only if a Blend pool factory's `is_pool` returns true for it (pool-factory/src/pool_factory.rs:118-121). Two factories are checked, both taken from https://docs.blend.capital/mainnet-deployments:
  - v2 factory: `CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU`
  - v2.1 factory: `CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL`

### Event layout (blend-contracts-v2, tag v2.0.0, commit c19abee)

| event | topics | data | source |
|---|---|---|---|
| new_auction | `["new_auction", auction_type: u32, user: Address]` | `(percent: u32, auction_data: AuctionData)` | pool/src/events.rs:319-338, emitted at pool/src/contract.rs:576 |
| fill_auction | `["fill_auction", auction_type: u32, user: Address]` | `(filler: Address, fill_percent: i128, filled_auction_data: AuctionData)` | pool/src/events.rs:340-362, emitted at pool/src/pool/actions.rs:218, 239, 258 |
| delete_auction | `["delete_auction", auction_type: u32, user: Address]` | `()` | pool/src/events.rs:364-375 |

The auction struct and its fields:

- `AuctionData { bid: Map<Address, i128>, lot: Map<Address, i128>, block: u32 }` (pool/src/auctions/auction.rs:38-58).
- For a user liquidation the bid is dTokens and the lot is bTokens (auction.rs:43, 51).
- `block` is the creation ledger + 1 (auctions/user_liquidation_auction.rs:32).
- The auction types are UserLiquidation 0, BadDebtAuction 1 and InterestAuction 2 (auction.rs:18-23).

These lines are from v2.0.0. I did not read the v2.1 source; the v2.1 pool above emits the same event names with the same topic layout, which the scan decoded without error.

`filled_auction_data` is the portion already scaled for k and for the fill percent. It keeps the auction's own `block` (auction.rs:198-201). So **k = fill event ledger - filled_auction_data.block** comes from the fill event alone, without pairing it with its `new_auction`.

### What each path returned

| path | result |
|---|---|
| a) Raven MCP | No Blend analytics or liquidation data. Scout `listContracts` returns 17 Blend contracts but no event history. Lumen Loop returns only prose about the auction mechanism (docs.blend.capital/users/auctions). Its data skill points to Hubble, data lakes and indexers for data older than about 7 days. |
| b) Dune | The table `stellar.history_contract_events` exists, with columns including `contract_id`, `topics_decoded`, `data_decoded` and `ledger_sequence` (https://dune.com/docs/data-catalog/stellar/history_contract_events.md). No Blend-decoded tables were found. No Dune API key is configured here, so nothing was queried. |
| c) Hubble (BigQuery) | The Cloud SDK is installed (not on PATH) and has a credentialed account. Its token refresh fails: `invalid_grant: Bad Request ... Please run: gcloud auth login`. Per the brief, nothing was re-authed and no query ran. |
| d) Mainnet RPC getEvents | Worked. `ledgerRetentionWindow` is 120,960 on the four providers that answered: gateway.fm, sorobanrpc.com, lightsail.network and ankr. Scanned ledgers 65,939,271 to 66,060,230, which is 2026-12-11 11:10 UTC to 2026-12-18 11:11 UTC. Results are below. |

RPC events by contract over that window:

| contract | Blend v2 factory says | events |
|---|---|---|
| `CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO` | v2.1 pool | new_auction type 2: 14, fill_auction type 2: 14 |
| `CACSQWCMKG45TUHCQ3LXHOB7YEEJH4W376ZHQPXH2IZ3TE4NJHFZMCY7` | not a pool of either factory (has a pool-style `get_config`) | new_auction type 2: 5, fill_auction type 2: 5 (excluded) |
| `CDVQVKOY2YSXS2IC7KN6MNASSHPAO7UN2UR2ON4OI2SKMFJNVAMDX6DP` | not a pool of either factory (no `get_config`; topic 1 is not a u32) | 1 `fill_auction` event (excluded) |

On Blend v2 and v2.1 pools there were **0 type-0 events of any kind** (new, fill or delete) and 0 type-1 events. 14 type-2 interest auctions were filled; they are excluded.

Sanity check on the factory test: the two v2 pools in Raven's Scout registry, `CCCCIQSD...OGYFS` and `CAJJZSGM...BXBD`, return `is_pool = true` on the v2 factory and false on v2.1.

## Hubble history (2026-12-22)

### Access and cost rules

- `bq` from the Google Cloud SDK, billed to the user's own project. `bq ls --project_id=crypto-stellar` lists the public datasets `crypto_stellar`, `crypto_stellar_dbt`, `crypto_stellar_views` and `snapshots`.
- Every query was dry-run first. Every real run had `--maximum_bytes_billed=50000000000` (50 GB). Every event query filters on the partition column `closed_at`.
- Table: `crypto-stellar.crypto_stellar.history_contract_events_v2`, partitioned by DAY on `closed_at` and clustered by `contract_id` (from `bq show --schema`; 48,844,411,608 rows). Columns used: `contract_id`, `ledger_sequence`, `closed_at`, `transaction_hash`, `successful`, `topics_decoded`, `data_decoded`.
- Clustering did not reduce the bill. Each real run billed what its dry run estimated (2026-02: dry run 31,922,212,304 bytes, billed 31,922,847,744).
- The full range in one query dry-ran at 592,780,745,184 bytes, so it was split by date: one window per month from 2025-04-01, with 2026-11 and 2026-12 halved because their monthly dry runs were 72,248,011,388 and 54,458,655,406 bytes.

### Pools

Taken from `crypto_stellar_dbt.contract_data_current`: the persistent entries `Contracts(address) = true` of each factory, which is what `is_pool` reads (pool-factory/src/pool_factory.rs:118-121). Factories are from https://docs.blend.capital/mainnet-deployments.

- v2 factory `CDSYOAVX...G4QSU`, 12 pools: `CBNR7PYF...MDK3`, `CB4OFHAY...O2ED`, `CALRF5I2...RVI`, `CADR6Q2U...TQVY`, `CDZVHCO7...BUMUY`, `CDMAVJPF...FPVAI`, `CBYOBT7Z...ZIRF`, `CAE7QVOM...YHXC`, `CCCCIQSD...OGYFS` (YieldBlox), `CAJJZSGM...BXBD`, `CC4HHXPK...C6UXG`, `CAIYBZSB...E236`. The earliest entry is at ledger 56,630,960 (2025-04-15).
- v2.1 factory `CACUXRNB...C63AL`, 1 pool: `CBAKAZUE...NIQWAO`.
- Full addresses are in the query below.

### Query

```sql
-- one run per window [start, end)
SELECT contract_id, ledger_sequence, closed_at, transaction_hash, successful,
       TO_JSON_STRING(topics_decoded) AS topics, TO_JSON_STRING(data_decoded) AS data
FROM `crypto-stellar.crypto_stellar.history_contract_events_v2`
WHERE closed_at >= @start AND closed_at < @end
  AND contract_id IN ('CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO','CBNR7PYFY775UG7W37B4OJG2OBBUKLFW6VIBHFDKKLR2HECPRMRZMDK3',
    'CB4OFHAY2TAEYUVPOJS36S657C6NYMSIFUNCCA5AHYT46Y5XUID3O2ED','CALRF5I2OCJCU577R6MZBCY5IIXNMAAG6PNMN7GUKEYIXBJCJN2FJRVI',
    'CADR6Q2UOCDJAGXMAB2E6SRT35STLZ2IGLZUCXJQG7TC2LNKCU5RTQVY','CDZVHCO7LDUJZSME3PJPJXAKT7F6W5IXSOXTJ2QEK3Y2X2CDUREBUMUY',
    'CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI','CBYOBT7ZCCLQCBUYYIABZLSEGDPEUWXCUXQTZYOG3YBDR7U357D5ZIRF',
    'CAE7QVOMBLZ53CDRGK3UNRRHG5EZ5NQA7HHTFASEMYBWHG6MDFZTYHXC','CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS',
    'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD','CC4HHXPKR3FIXUQEC53MAK2IVWD6APAEBBXP5XCIW5FISN6PQOAC6UXG',
    'CAIYBZSBI6XXI3W7EDXDRWLUBK3RCAPHTK4DNX74DZGWE53KYWBHE236')
  AND TO_JSON_STRING(topics_decoded) LIKE '%_auction%'
```

The windows were run with literal dates in place of `@start` and `@end`.

### Decoding

`node research/hubble_decode.ts <window json dir> <events json>` decodes with the layout above (events.rs:319-375).

- Each auction event row came back exactly twice, so rows are deduped on (tx, ledger, topics, data).
- The 7,926 `fn_return` diagnostic rows that the LIKE also matched are dropped.
- The 107 rows from unsuccessful transactions are dropped.
- Result: 10,905 events. Interest auctions are type 2: 5,023 new, 5,078 fills, 1 delete. User liquidations are type 0: 331 new, 449 fills. Bad debt is type 1: 11 new, 12 fills.
- `hubble_auction_events.json` keeps the type 0 and type 1 events (803). Type 2 is left out for size.

`node research/hubble_analyze.ts research/hubble_auction_events.json research/hubble_reserve_configs.json research/blend_mainnet_liquidations.csv` writes the CSV and prints the statistics. k is the fill ledger minus the filled auction's `block`, which the fill keeps from creation (auction.rs:198-201).

### Results: user liquidation fills (type 0)

| | all | excluding the YieldBlox window | YieldBlox window |
|---|---|---|---|
| fills (auctions) | 449 (331) | 396 (294) | 53 (37) |
| first, last (UTC) | 2025-05-15 08:41, 2026-12-20 15:11 | same | 2026-02-22 00:35, 2026-02-24 05:48 |
| k min / p25 / median / p75 / max | 36 / 177 / 182 / 193 / 421 | 36 / 177 / 181 / 189.25 / 421 | 128 / 188 / 218 / 244 / 398 |
| share at k >= 200 | 19.2% | 13.4% | 62.3% |
| fills with a known incentive | 243 | 224 | 19 |
| loss % of bid min / p25 / median / p75 / max | -77.28 / 1.79 / 3.30 / 6.81 / 703.57 | -77.28 / 1.79 / 2.94 / 6.03 / 703.57 | -0.37 / 7.25 / 7.86 / 32.84 / 64.57 |

- By pool: `CAJJZS` 221, `CCCCIQ` 175 (53 of them in the YieldBlox window), `CBYOBT` 21, `CAE7QV` 19, `CBAKAZ` (v2.1) 9, `CDMAVJ` 4.
- 331 fills took 100% of what was left. The other 118 were partial.
- 3 fills came at k >= 400, where the bid scales to zero (auction.rs:216-219).
- The median k of 182 sits just past the k = 175 to 176 where a fill turns profitable at an incentive near 1.14 (lot modifier 1 / 1.14). That is the same break-even this repo's testnet demo shows (k = 175 projected, k = 176 realised).

### Loss as a % of bid

- Formula: incentive * lotMod(k) / bidMod(k) - 1, using the auction mirror in `packages/core/src/auction.ts` (Blend auction.rs:207-226). The fill percent cancels out.
- Incentive: 1 + (1 - avg_cf / avg_lf) / 2 (user_liquidation_auction.rs:110-122), where avg_lf is the mean of 1 / l_factor. With one collateral factor and one liability factor this is 1 + (1 - c_factor * l_factor) / 2.
- Factors come from each pool's `ResConfig` entries in `contract_data_current`. A fill gets an incentive only if every config it uses was last modified at or before the fill ledger, so the value used was the value in force.
- Fills whose lot or bid mixes assets with different factors would need USD weights, so they get no incentive. That leaves 203 fills without one, plus 3 with an empty bid or lot.
- Assumptions:
  - Prices do not move between creation and fill.
  - The lot was not capped at all collateral (a capped lot carries less than the incentive).
  - These assumptions explain the 15 negative values: a fill can only lose money for the liquidator if prices moved after creation.
- The large values are fills late in the bid decay. For example, k = 372 leaves 14% of the bid against the full lot (+703.57%).
- Spot check: one fill at k = 158 traded 142.58 bEURC for 139.81 dUSDC. The mirror gives +18.5%, close to the raw token ratio at EURC near 1.17 USD.

**No USD total.** Hubble has classic DEX trades (`history_trades`) but no Blend oracle price table. A USD figure would need the oracle prices rebuilt from contract storage history, plus each reserve's b_rate and d_rate at every fill ledger. None of that was queried in the timebox, so only the percentages are reported, as the brief allows.

### YieldBlox window, reported apart

- 53 fills (37 auctions), all in pool `CCCCIQSD...OGYFS`, from 2026-02-22 00:35:38 to 2026-02-24 05:48:58 UTC. The CSV marks them `yieldblox_window=yes`.
- The incident:
  - On 2026-02-22 the pool was drained by manipulating the USTRY collateral price (Rekt, 2026-02-27, via https://lumenloop.com/news/yieldblox-rekt).
  - The first payout to the attacker landed at 00:22:09 UTC in tx `ae721cac...a31ff` (Blockaid incident write-up, https://www.blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack).
  - The DAO froze the pool on 2026-02-24 (https://lumenloop.com/governance/freeze-yieldblox-pool).
- The first fill in this window came 13 minutes after the drain. These fills may be exploit-related, so they are kept out of the "excluding" column.

### Bad debt auctions (type 1)

12 fills, 2025-10-14 to 2026-03-22. They are not in the CSV.

### Jobs and bytes billed

The dry runs bill nothing. Every real job is listed below, with `totalBytesBilled` from `bq show -j`.

| job | bytes billed |
|---|---|
| `pc_2026_02_01_1797889921` | 31,922,847,744 |
| `pc_2025_04_01_1797889984` | 33,799,798,784 |
| `pc_2025_05_01_1797890009` | 36,450,598,912 |
| `pc_2025_06_01_1797890033` | 34,455,158,784 |
| `pc_2025_07_01_1797890057` | 38,752,223,232 |
| `pc_2025_08_01_1797890082` | 39,854,276,608 |
| `pc_2025_09_01_1797890105` | 35,144,073,216 |
| `pc_2025_10_01_1797890129` | 39,262,879,744 |
| `pc_2025_11_01_1797890152` | 40,205,549,568 |
| `pc_2025_12_01_1797890176` | 34,660,679,680 |
| `pc_2026_01_01_1797890203` | 32,432,455,680 |
| `pc_2026_03_01_1797890230` | 34,985,738,240 |
| `pc_2026_04_01_1797890257` | 39,324,745,728 |
| `pc_2026_05_01_1797890286` | 41,847,619,584 |
| `pc_2026_06_01_1797890316` | 39,252,393,984 |
| `pc_2026_07_01_1797890344` | 39,030,095,872 |
| `pc_2026_08_01_1797890373` | 39,036,387,328 |
| `pc_2026_09_01_1797890405` | 36,726,374,400 |
| `pc_2026_10_01_1797890439` | 40,224,423,936 |
| `pc_2026_11_01_1797890471` | 26,496,466,944 |
| `pc_2026_11_16_1797890500` | 45,752,516,608 |
| `pc_2026_12_01_1797890530` | 28,591,521,792 |
| `pc_2026_12_12_1797890562` | 25,947,013,120 |
| `parachute_pools_1797889650` | 150,994,944 |
| `pc_resconfig_1797890790` | 653,262,848 |
| **total, 25 jobs** | **834,960,097,280** |
