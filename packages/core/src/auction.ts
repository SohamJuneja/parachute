// Pure mirror of Blend v2.0.0 user-liquidation auction scaling and valuation.
//
// Sources (blend-capital/blend-contracts-v2 @ v2.0.0, commit c19abee):
// - an auction starts on the next ledger: block = sequence + 1
//   (pool/src/auctions/user_liquidation_auction.rs:32)
// - block modifiers (pool/src/auctions/auction.rs:209-226): with k = sequence - block,
//     k <= 200:        lot = k * 0.5%, bid = 100%
//     200 < k < 400:   lot = 100%, bid = 100% - (k - 200) * 0.5%
//     k >= 400:        lot = 100%, bid = 0
// - percent filled (auction.rs:229): percent * 1e5 in 7 decimals
// - bid side (auction.rs:230-243): base = ceil(amount * pct), filled = ceil(base * bid_mod)
// - lot side (auction.rs:244-257): base = floor(amount * pct), filled = floor(base * lot_mod)
// - fill request type 6 = FillUserLiquidationAuction (pool/src/pool/actions.rs:30),
//   with the percent filled in `amount` (actions.rs:207-214)
// - valuation: b_tokens to asset floor(b * b_rate / 1e12), d_tokens to asset
//   ceil(d * d_rate / 1e12) (pool/src/pool/reserve.rs:174-184)
// Fixed-point rounding as soroban-fixed-point-math i128 fixed_mul_floor/ceil
// for non-negative operands.

export const SCALAR_7 = 10_000_000n;
export const SCALAR_12 = 1_000_000_000_000n;
export const PER_BLOCK = 50_000n; // 0.5% in 7 decimals

/** Asset address -> token amount (b-tokens for the lot, d-tokens for the bid). */
export type Tokens = Record<string, bigint>;
export type AuctionData = { bid: Tokens; lot: Tokens; block: number };

export const mulFloor = (x: bigint, y: bigint, d: bigint): bigint => (x * y) / d;
export const mulCeil = (x: bigint, y: bigint, d: bigint): bigint => (x * y + d - 1n) / d;

/** Lot and bid modifiers (7 decimals) at block offset k. */
export function modifiers(k: number): { lot: bigint; bid: bigint } {
  if (k < 0) throw new Error(`auction has not started: k = ${k}`);
  const K = BigInt(k);
  if (K > 200n) return { lot: SCALAR_7, bid: K < 400n ? SCALAR_7 - (K - 200n) * PER_BLOCK : 0n };
  return { lot: K * PER_BLOCK, bid: SCALAR_7 };
}

/** The part of the auction a fill of `percent` at offset k transfers. */
export function scaleAuction(a: AuctionData, k: number, percent = 100): { bid: Tokens; lot: Tokens } {
  if (percent <= 0 || percent > 100) throw new Error(`percent filled must be 1..100, got ${percent}`);
  const pct = BigInt(percent) * 100_000n;
  const m = modifiers(k);
  const bid: Tokens = {};
  const lot: Tokens = {};
  for (const [asset, amount] of Object.entries(a.bid)) {
    const scaled = mulCeil(mulCeil(amount, pct, SCALAR_7), m.bid, SCALAR_7);
    if (scaled > 0n) bid[asset] = scaled;
  }
  for (const [asset, amount] of Object.entries(a.lot)) {
    const scaled = mulFloor(mulFloor(amount, pct, SCALAR_7), m.lot, SCALAR_7);
    if (scaled > 0n) lot[asset] = scaled;
  }
  return { bid, lot };
}

/** Live reserve rates (12 decimals) and oracle prices (7 decimals), by asset. */
export type Market = { bRate: Tokens; dRate: Tokens; price: Tokens };

/** USD value (7 decimals) of lot b-tokens: rounded down, as the filler receives them. */
export function lotValue(lot: Tokens, m: Market): bigint {
  let v = 0n;
  for (const [asset, b] of Object.entries(lot)) v += mulFloor(mulFloor(b, need(m.bRate, asset), SCALAR_12), need(m.price, asset), SCALAR_7);
  return v;
}

/** USD value (7 decimals) of bid d-tokens: rounded up, as the filler owes them. */
export function bidValue(bid: Tokens, m: Market): bigint {
  let v = 0n;
  for (const [asset, d] of Object.entries(bid)) v += mulCeil(mulCeil(d, need(m.dRate, asset), SCALAR_12), need(m.price, asset), SCALAR_7);
  return v;
}

export type FillQuote = { k: number; lot: Tokens; bid: Tokens; lotUsd: bigint; bidUsd: bigint; profit: bigint };

/** Filler profit at offset k; equal to the borrower's loss on the filled part. */
export function quoteFill(a: AuctionData, k: number, m: Market, percent = 100): FillQuote {
  const s = scaleAuction(a, k, percent);
  const lotUsd = lotValue(s.lot, m);
  const bidUsd = bidValue(s.bid, m);
  return { k, lot: s.lot, bid: s.bid, lotUsd, bidUsd, profit: lotUsd - bidUsd };
}

/** First block offset at which the fill profit reaches `minProfit` (USD, 7 decimals). */
export function firstProfitable(a: AuctionData, m: Market, minProfit = 1n, percent = 100): number | undefined {
  for (let k = 0; k < 400; k++) if (quoteFill(a, k, m, percent).profit >= minProfit) return k;
  return undefined;
}

function need(t: Tokens, asset: string): bigint {
  const v = t[asset];
  if (v === undefined) throw new Error(`no rate or price for ${asset}`);
  return v;
}

/** Cents, rounded half away from zero, for tables. */
export function usd(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const cents = (a + 50_000n) / 100_000n;
  return `${neg ? "-" : ""}$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
