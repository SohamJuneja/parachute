// Live market reads (rates, prices, positions), Blend's health factor and the
// equity view.
//
// Blend v2.0.0: get_reserve accrues interest to the current ledger before
// returning (pool/src/contract.rs:443-446 -> Reserve::load, pool/src/pool/reserve.rs:35-60),
// so b_rate and d_rate read here are live.

import { xdr } from "@stellar/stellar-sdk";
import { type FillQuote, type Market, mulCeil, mulFloor, SCALAR_12, SCALAR_7 } from "./auction.ts";
import { type BlendReserve, hfOf, positionData } from "./blend-health.ts";
import { type Chain, read, sv } from "./chain.ts";
import type { Deployment } from "./deployment.ts";

type Reserve = { config: { index: number; decimals: number; c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint } };
type PriceData = { price: bigint; timestamp: bigint };
export type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint>; supply: Record<string, bigint> };

const stellarAsset = (a: string) => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(a)]);

/** Live rates and oracle prices for XLM and PUSD. */
export async function readMarket(c: Chain, st: Deployment, source: string): Promise<Market> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const oracle = st.contracts.demo_oracle!;
  const [rx, rp, px, pp] = await Promise.all([
    read<Reserve>(c, source, pool, "get_reserve", [sv.addr(xlm)]),
    read<Reserve>(c, source, pool, "get_reserve", [sv.addr(pusd)]),
    read<PriceData>(c, source, oracle, "lastprice", [stellarAsset(xlm)]),
    read<PriceData>(c, source, oracle, "lastprice", [stellarAsset(pusd)]),
  ]);
  return {
    bRate: { [xlm]: BigInt(rx.data.b_rate), [pusd]: BigInt(rp.data.b_rate) },
    dRate: { [xlm]: BigInt(rx.data.d_rate), [pusd]: BigInt(rp.data.d_rate) },
    price: { [xlm]: BigInt(px.price), [pusd]: BigInt(pp.price) },
  };
}

export function readPositions(c: Chain, st: Deployment, source: string, account: string): Promise<Positions> {
  return read<Positions>(c, source, st.contracts.pool!, "get_positions", [sv.addr(account)]);
}

/** HF value returned when an account has no liability. */
export const HF_NO_DEBT = 2n ** 127n - 1n;

/**
 * Blend's health factor (7 decimals) for an XLM-collateral, PUSD-debt account,
 * with blend-health.ts positionData (pool/src/pool/health_factor.rs:27-84):
 * c_factor and l_factor first, then the price; the demo oracle has 7 decimals.
 * Rates come from `m` when given (otherwise read live).
 */
export async function healthFactor(c: Chain, st: Deployment, source: string, account: string, m?: Market): Promise<bigint> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const [market, pos, rx, rp] = await Promise.all([
    m ? Promise.resolve(m) : readMarket(c, st, source),
    readPositions(c, st, source, account),
    read<Reserve>(c, source, pool, "get_reserve", [sv.addr(xlm)]),
    read<Reserve>(c, source, pool, "get_reserve", [sv.addr(pusd)]),
  ]);
  const reserve = (r: Reserve, asset: string): BlendReserve => ({
    index: r.config.index,
    decimals: r.config.decimals,
    cFactor: BigInt(r.config.c_factor),
    lFactor: BigInt(r.config.l_factor),
    bRate: market.bRate[asset]!,
    dRate: market.dRate[asset]!,
  });
  // the XLM reserve's collateral and the PUSD reserve's debt only, as before
  const positions = { collateral: { [rx.config.index]: BigInt(pos.collateral[String(rx.config.index)] ?? 0n) }, liabilities: { [rp.config.index]: BigInt(pos.liabilities[String(rp.config.index)] ?? 0n) } };
  const prices = new Map([[rx.config.index, market.price[xlm]!], [rp.config.index, market.price[pusd]!]]);
  return hfOf(positionData(positions, [reserve(rx, xlm), reserve(rp, pusd)], prices, 7)) ?? HF_NO_DEBT;
}

export type Equity = {
  /** XLM collateral in the pool, underlying (7 decimals) */
  collateralXlm: bigint;
  /** XLM in the account itself */
  walletXlm: bigint;
  collateralUsd: bigint;
  pusdBalance: bigint;
  liabilityPusd: bigint;
  liabilityUsd: bigint;
  /** collateral value + account PUSD balance - liability value (USD, 7 decimals) */
  equity: bigint;
};

/**
 * equity(account, price) = XLM collateral value at `xlmPrice` + the account's
 * PUSD balance - PUSD liability value, with live b_rate and d_rate. Collateral
 * rounds down and liabilities round up, as Blend values them (reserve.rs:174-184).
 */
export async function equity(c: Chain, st: Deployment, source: string, account: string, xlmPrice?: bigint, m?: Market): Promise<Equity> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const market = m ?? (await readMarket(c, st, source));
  const [pos, pusdBalance, walletXlm] = await Promise.all([
    readPositions(c, st, source, account),
    read<bigint>(c, source, pusd, "balance", [sv.addr(account)]),
    read<bigint>(c, source, xlm, "balance", [sv.addr(account)]),
  ]);
  const price = xlmPrice ?? market.price[xlm]!;
  const bXlm = BigInt(pos.collateral["0"] ?? 0n);
  const dPusd = BigInt(pos.liabilities["1"] ?? 0n);
  const collateralXlm = mulFloor(bXlm, market.bRate[xlm]!, SCALAR_12);
  const liabilityPusd = mulCeil(dPusd, market.dRate[pusd]!, SCALAR_12);
  const collateralUsd = mulFloor(collateralXlm, price, SCALAR_7);
  const liabilityUsd = mulCeil(liabilityPusd, market.price[pusd]!, SCALAR_7);
  return {
    collateralXlm,
    walletXlm,
    collateralUsd,
    pusdBalance,
    liabilityPusd,
    liabilityUsd,
    equity: collateralUsd + pusdBalance - liabilityUsd,
  };
}

/**
 * Equity at `price` if the user-liquidation fill `q` lands: the position
 * loses the lot (bTokens) and the bid (dTokens) moves to the filler
 * (auctions/user_liquidation_auction.rs:215-216). Same rounding as equity().
 * Returns the equity and the XLM the account still holds.
 */
export function equityAfterFill(
  bXlm: bigint,
  dPusd: bigint,
  pusdBalance: bigint,
  walletXlm: bigint,
  q: FillQuote,
  m: Market,
  xlm: string,
  pusd: string,
  price: bigint,
): { equity: bigint; xlm: bigint } {
  const b = bXlm - (q.lot[xlm] ?? 0n);
  const d = dPusd - (q.bid[pusd] ?? 0n);
  const held = mulFloor(b, m.bRate[xlm]!, SCALAR_12);
  const coll = mulFloor(held, price, SCALAR_7);
  const liab = mulCeil(mulCeil(d, m.dRate[pusd]!, SCALAR_12), m.price[pusd]!, SCALAR_7);
  return { equity: coll + pusdBalance - liab, xlm: held + walletXlm };
}

export type Utilization = { supplied: bigint; borrowed: bigint; util: bigint; maxUtil: bigint };

/**
 * A reserve's utilization the way Blend computes it (pool/src/pool/reserve.rs
 * utilization: liabilities over supply, 7 decimals, rounded up, capped at 1),
 * and its max_util (pool/src/storage.rs ReserveConfig). A borrow that would
 * take it over max_util fails with InvalidUtilRate (1207).
 */
export async function reserveUtilization(c: Chain, source: string, pool: string, asset: string): Promise<Utilization> {
  const r = await read<{ config: { max_util: number }; data: { b_rate: bigint; d_rate: bigint; b_supply: bigint; d_supply: bigint } }>(c, source, pool, "get_reserve", [sv.addr(asset)]);
  const supplied = mulFloor(BigInt(r.data.b_supply), BigInt(r.data.b_rate), SCALAR_12);
  const borrowed = mulCeil(BigInt(r.data.d_supply), BigInt(r.data.d_rate), SCALAR_12);
  return { supplied, borrowed, util: utilizationOf(supplied, borrowed), maxUtil: BigInt(r.config.max_util) };
}

/** Blend's utilization (7 decimals) for a supply and its liabilities. */
export function utilizationOf(supplied: bigint, borrowed: bigint): bigint {
  if (borrowed === 0n) return 0n;
  if (borrowed >= supplied) return SCALAR_7;
  return mulCeil(borrowed, SCALAR_7, supplied);
}
