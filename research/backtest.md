# Backtest: Blend liquidations vs. a Parachute rescue

**This is a what-if, not a record of what happened.** None of these borrowers used Parachute, and Parachute is not deployed on mainnet. The numbers assume each borrower had opened the loan inside a Parachute account, kept a reserve of the debt asset in it big enough for the rescue, and that a keeper was live and got its transaction in before the liquidation. Under those assumptions, it compares what the liquidation discount cost each borrower with the fee a rescue of the same debt would have charged.

## Reproduce

```
npm run backtest
```

It reads `blend_mainnet_liquidations.csv` and the committed price cache `backtest_prices.json`, prints the table below and writes one row per fill to `backtest_fills.csv`. No network, no keys. `npm run backtest -- --fetch` rebuilds the cache from the two price APIs first (see Prices for why the cache is committed).

## Results

243 fills, June 2025 to December 2026, all of them priced. USD, rounded.

| | Fills | Debt cleared | Borrower loss to the discount | Median loss per fill | Rescue fee at 25 bps | Median | Rescue fee at 200 bps | Median |
|---|---|---|---|---|---|---|---|---|
| All fills | 243 | $408,230 | $35,180 | $0.72 | $1,021 | $0.08 | $8,165 | $0.61 |
| Outside the Feb 2026 window | 224 | $167,802 | $9,617 | $0.50 | $420 | $0.05 | $3,356 | $0.39 |
| Feb 2026 window | 19 | $240,428 | $25,562 | $53.11 | $601 | $0.72 | $4,809 | $5.74 |

In total the discount cost these borrowers about 34 times what a rescue at the trigger would have charged, and about 4 times the 200 bps bound. Outside the February window the ratios are 23x and 2.9x.

Some details that change how far to lean on those totals:

- **A few fills carry most of it.** The five largest losses are 72.5% of the total. The largest single fill, on 2026-02-22 in the YieldBlox pool, cleared about $190,000 of XLM debt at a 7.86% discount: $14,948, more than half of the February window on its own.
- **Most fills are small.** The median fill cleared about $31 of debt (a quarter cleared under $2), so the medians are cents and dollars.
- **Not every fill favours Parachute.** In 18 fills the liquidation cost the borrower less than a 25 bps fee would have. In 73 it cost less than the 200 bps bound. Of the 73, 61 filled at k <= 180, early in the auction where the discount is still small, and 15 have a negative loss (next point).
- **15 fills show a negative loss**, -$123 in total. The CSV's loss assumes prices did not move between auction start and fill. A negative value means they did, against the liquidator. The totals keep these as they are.
- **5 fills lost more than 100% of the debt they cleared** (k >= 308, late in the bid decay where the bid scales towards zero), $295 in total.
- **15 fills were too small to rescue.** At 25 bps their fee is under 1.5 times a rescue's network fee, so our keeper would skip them (packages/core/src/economics.ts). They hold $0.18 of the loss.

## Method

**Fills.** The 243 rows of `blend_mainnet_liquidations.csv` that have an `incentive`: every config they use was in force at the fill, and the lot and bid each have a single collateral and liability factor. `research/README.md` ("Loss as a % of bid") describes how the incentive and `loss_pct_of_bid` were reconstructed. No new Hubble or BigQuery query was run.

**What the borrower lost.** `loss_pct_of_bid` is the extra collateral value the liquidator took per unit of debt it repaid. In USD, the loss is `loss_pct_of_bid x debt cleared`.

**Debt cleared, in USD.** The fill's bid is in dTokens. The script values it as `dTokens x price`, which treats `d_rate` as 1. A reserve's `d_rate` starts at 1.0 and only grows with interest (Blend v2.0.0 pool/src/pool/config.rs:138-139), so the real debt was at least this. Every USD figure here is a lower bound, losses and fees alike. The ratio between the two does not depend on `d_rate`.

For 10 AQUA-debt fills in July 2025 no free source has an AQUA price (see Prices). Each of them had a USDC lot. For those the lot is valued instead (bTokens at `b_rate` 1, also a lower bound) and the debt is `lot / (1 + loss_pct)`, the same relation the loss percentage comes from.

**What a rescue would have charged.** The fee curve is in contracts/guard/src/fee.rs: 25 bps of the amount repaid at the trigger, rising linearly to 200 bps at Blend's HF floor of 1.0000100. The script calls the same curve through `feeBps` in packages/core. Two cases:

- **Fired at trigger 1.05:** 25 bps. This is what a keeper earns when it rescues as soon as the loan crosses the trigger, which is what the curve pays it to do.
- **Conservative bound:** 200 bps, the most the guard ever lets a keeper take. It covers a keeper that fires late, including a rescue during a live auction.

Both assume the rescue repays the same debt the liquidation cleared. A real rescue repays just enough to lift HF from the trigger to the target, which is usually less, so the fee here is on the high side. Fees scale linearly with the amount, so they are easy to rescale. The repayment itself is not a cost: it is the borrower's own reserve paying down the borrower's own debt. The network fee is paid by the keeper, not the borrower.

**Prices.** The CSV has none, so the script uses daily prices from two free public APIs that need no key:

- XLM and USDC: Kraken public OHLC, pairs `XLMUSD` and `USDCUSD`, daily candles, VWAP field (https://docs.kraken.com/api/docs/rest-api/get-ohlc-data).
- EURC, CETES, PYUSD, oUSD and AQUA: the SDEX, from SDF's public Horizon `trade_aggregations` against Circle USDC, one-day buckets, `avg` field (https://developers.stellar.org/docs/data/apis/horizon/api-reference/list-trade-aggregations), times Kraken's USDC/USD for that day. If an asset had no trade on the fill's day, the most recent day within the 7 before it is used.

The issuers are the ones in each reserve's SAC metadata (`hubble_reserve_configs.json`).

Why these sources and not others:

- Kraken returns only the 720 most recent daily candles. On 2026-12-26 that reached back to 2025-01-05, which covers every fill. The cache is committed so the backtest still runs once those days roll off.
- SDF's Horizon keeps history from ledger 59,892,481 (`history_elder_ledger` on https://horizon.stellar.org/, 2026-12-26), which closed 2025-11-17 16:25 UTC. Stellar assets other than XLM and USDC have no price before that, which is what forced the lot-side valuation for the July 2025 AQUA fills.
- Two other free sources were tried and could not be used. CoinGecko's keyless API refused any range older than 365 days (error 10012, "Public API users are limited to querying historical data within the past 365 days"). StellarExpert's API answered HTTP 402, Payment Required.

## Caveats

1. **Everything assumes Parachute was in place.** Each borrower would have needed a Parachute account holding the loan, a reserve of the debt asset at least as large as the repayment plus the fee, and a live keeper. For the largest fill that is a reserve of about $190,000 of XLM. Many borrowers would not keep that much idle. A smaller reserve means a partial rescue, and part of the loss comes back.
2. **Not every liquidation was preventable.** If the price fell from above the trigger to below 1.0 between two oracle updates, there was no window at the trigger. The guard can still rescue during a live auction (at up to 200 bps), which is what the 200 bps column bounds. But a fast enough fill would have beaten any keeper.
3. **The February 2026 window is the YieldBlox exploit.** Those 19 fills are all in the YieldBlox pool and started 13 minutes after the price-manipulation drain of 2026-02-22 (`research/README.md` has the sources). The guard reads the pool's own oracle, so it would have seen the same manipulated prices. Some of these liquidations may be part of the incident rather than ordinary market moves. Read that row with care. It is reported apart for that reason.
4. **Daily prices, not the price at the fill.** VWAP for the UTC day can differ from the price at the ledger, most of all on crash days like 2026-02-22.
5. **The loss percentages inherit the CSV's assumptions.** Prices did not move between auction start and fill, and the lot was not capped at the user's whole collateral (`research/README.md`).
6. **Lower bounds in USD.** `d_rate` and `b_rate` are taken as 1, so true USD amounts are somewhat higher, for losses and fees alike.
