// Live market reads (rates, prices, positions) and the equity view.
//
// Blend v2.0.0: get_reserve accrues interest to the current ledger before
// returning (pool/src/contract.rs:443-446 -> Reserve::load, pool/src/pool/reserve.rs:35-60),
// so b_rate and d_rate read here are live.

import { xdr } from "@stellar/stellar-sdk";
import type { Deployment } from "../../scripts/lib/net.ts";
import { read, sv } from "../../scripts/lib/net.ts";
import { type Market, mulCeil, mulFloor, SCALAR_12, SCALAR_7 } from "./auction.ts";

type Reserve = { config: { index: number }; data: { b_rate: bigint; d_rate: bigint } };
type PriceData = { price: bigint; timestamp: bigint };
export type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint>; supply: Record<string, bigint> };

const stellarAsset = (a: string) => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(a)]);

/** Live rates and oracle prices for XLM and PUSD. */
export async function readMarket(st: Deployment, source: string): Promise<Market> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const oracle = st.contracts.demo_oracle!;
  const [rx, rp, px, pp] = await Promise.all([
    read<Reserve>(source, pool, "get_reserve", [sv.addr(xlm)]),
    read<Reserve>(source, pool, "get_reserve", [sv.addr(pusd)]),
    read<PriceData>(source, oracle, "lastprice", [stellarAsset(xlm)]),
    read<PriceData>(source, oracle, "lastprice", [stellarAsset(pusd)]),
  ]);
  return {
    bRate: { [xlm]: BigInt(rx.data.b_rate), [pusd]: BigInt(rp.data.b_rate) },
    dRate: { [xlm]: BigInt(rx.data.d_rate), [pusd]: BigInt(rp.data.d_rate) },
    price: { [xlm]: BigInt(px.price), [pusd]: BigInt(pp.price) },
  };
}

/**
 * Blend's health factor (7 decimals) for an XLM-collateral, PUSD-debt account,
 * computed as pool/src/pool/health_factor.rs:27-84 does: collateral base =
 * value * c_factor (down), liability base = value / l_factor (up).
 */
export async function healthFactor(st: Deployment, source: string, account: string, m?: Market): Promise<bigint> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  type Cfg = { config: { c_factor: number; l_factor: number } };
  const [market, pos, rx, rp] = await Promise.all([
    m ? Promise.resolve(m) : readMarket(st, source),
    readPositions(st, source, account),
    read<Cfg>(source, pool, "get_reserve", [sv.addr(xlm)]),
    read<Cfg>(source, pool, "get_reserve", [sv.addr(pusd)]),
  ]);
  const coll = mulFloor(mulFloor(BigInt(pos.collateral["0"] ?? 0n), market.bRate[xlm]!, SCALAR_12), market.price[xlm]!, SCALAR_7);
  const liab = mulCeil(mulCeil(BigInt(pos.liabilities["1"] ?? 0n), market.dRate[pusd]!, SCALAR_12), market.price[pusd]!, SCALAR_7);
  if (liab === 0n) return 2n ** 127n - 1n;
  const collBase = mulFloor(coll, BigInt(rx.config.c_factor), SCALAR_7);
  const liabBase = mulCeil(liab, SCALAR_7, BigInt(rp.config.l_factor));
  return mulFloor(collBase, SCALAR_7, liabBase);
}

export function readPositions(st: Deployment, source: string, account: string): Promise<Positions> {
  return read<Positions>(source, st.contracts.pool!, "get_positions", [sv.addr(account)]);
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
export async function equity(st: Deployment, source: string, account: string, xlmPrice?: bigint, m?: Market): Promise<Equity> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const market = m ?? (await readMarket(st, source));
  const [pos, pusdBalance, walletXlm] = await Promise.all([
    readPositions(st, source, account),
    read<bigint>(source, pusd, "balance", [sv.addr(account)]),
    read<bigint>(source, xlm, "balance", [sv.addr(account)]),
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
