# Blend mainnet liquidation fills

Goal: every user-liquidation auction (type 0) filled on Blend v2 mainnet pools.

Result on 2026-12-18: **no type-0 fills are reachable with the access this machine has.** The only path that returned events covers 7 days, and it holds zero type-0 events of any kind. `blend_mainnet_liquidations.csv` has only its header row. No numbers here are estimated.

## Reproduce

```
node research/blend_liquidations.ts [mainnet-rpc-url]
```

Defaults to `https://soroban-rpc.mainnet.stellar.gateway.fm`, a public mainnet RPC listed on the providers page (https://developers.stellar.org/docs/data/apis/rpc/providers). The script only reads, needs no keys and sends no transactions. It writes:

- `raw_auction_events.json`: scan parameters, a per-contract event summary, and every decoded auction event from Blend v2 pools.
- `blend_mainnet_liquidations.csv`: one row per type-0 fill. The columns are pool, pool_version, user, filler, auction_block, fill_ledger, k, fill_percent, lot_btokens, bid_dtokens, closed_at and tx.

## Query (RPC getEvents)

- The scan covers `getHealth.oldestLedger + 10` through `latestLedger`. The 10-ledger margin keeps the start inside the window while the oldest ledger moves.
- It uses three filters, `type: contract`, with topics `[Symbol(name), *, *]` for `name` in `new_auction`, `fill_auction` and `delete_auction`.
- Pagination follows the cursor until it passes `latestLedger`. One request scans at most 10,000 ledgers on these providers: a cursor's high 32 bits are its ledger, and the first response stopped at start + 9,999 with only 1 event. So a short page does not mean the scan has finished.
- Each emitting contract is kept only if a Blend pool factory's `is_pool` returns true for it (pool-factory/src/pool_factory.rs:118-121). Two factories are checked, both taken from https://docs.blend.capital/mainnet-deployments:
  - v2 factory: `CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU`
  - v2.1 factory: `CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL`

## Event layout (blend-contracts-v2, tag v2.0.0, commit c19abee)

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

## What each path returned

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

## For full history

Any one of these would extend the scan back to the v2 launch:

- **Hubble**, after `gcloud auth login`. Table `crypto-stellar.crypto_stellar.history_contract_events`. Its columns include `contract_id`, `topics_decoded`, `data_decoded`, `ledger_sequence`, `closed_at` and `in_successful_contract_call` (https://developers.stellar.org/docs/data/analytics/hubble/data-catalog/data-dictionary/bronze/history-contract-events). The table is partitioned by month on `closed_at` and clustered by `contract_id`, so filtering on both keeps the scan small. Run with `--dry_run` first to see the bytes. This query is untested:
  ```sql
  WITH pools AS (  -- factory "deploy" events carry the pool address as data (pool-factory/src/events.rs:6-16)
    SELECT DISTINCT JSON_VALUE(data_decoded) AS pool   -- check the decoded shape on one row first
    FROM `crypto-stellar.crypto_stellar.history_contract_events`
    WHERE contract_id IN ('CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU',
                          'CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL')
      AND TO_JSON_STRING(topics_decoded) LIKE '%deploy%'
  )
  SELECT contract_id, ledger_sequence, closed_at, transaction_hash, topics_decoded, data_decoded
  FROM `crypto-stellar.crypto_stellar.history_contract_events`
  WHERE contract_id IN (SELECT pool FROM pools)
    AND closed_at >= '2025-01-01'
    AND in_successful_contract_call
    AND TO_JSON_STRING(topics_decoded) LIKE '%auction%'
  ```
  `contract_event_xdr` can be decoded with the same `scValToNative` path as the RPC script if the decoded JSON is awkward.
- **Dune**, with an API key. Same table name under `stellar.` and similar columns.
- **A data lake**: the AWS public bucket `s3://aws-public-blockchain/v1.1/stellar/ledgers/pubnet`, or an RPC with an archive behind it (https://developers.stellar.org/docs/data/indexers/build-your-own/galexie/providers). This means scanning every ledger since the launch, which does not fit a 90-minute timebox.
