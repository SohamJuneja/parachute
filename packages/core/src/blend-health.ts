// Blend's health factor for any mix of reserves, the TypeScript twin of
// contracts/guard/src/health.rs (same steps, same rounding). Blend v2.0.0
// (the code Blend's mainnet v2.1 pools run, vendor/blend-v2.1/SOURCES.md):
// - pool/src/pool/health_factor.rs:27-78 for each reserve with a position:
//     collateral_base += price.fixed_mul_floor(effective_collateral, reserve.scalar)
//     collateral_raw  += price.fixed_mul_floor(collateral, reserve.scalar)
//     liability_base  += price.fixed_mul_ceil(effective_liability, reserve.scalar)
//     liability_raw   += price.fixed_mul_ceil(liability, reserve.scalar)
//   and health_factor.rs:81-84 hf = collateral_base.fixed_div_floor(liability_base, oracle_scalar)
// - pool/src/pool/reserve.rs:174-204 collateral = b_tokens * b_rate (floor, 12
//   decimals), effective = collateral * c_factor (floor, 7); liability =
//   d_tokens * d_rate (ceil), effective = liability / l_factor (ceil).
// - reserve.scalar is 10^ReserveConfig.decimals (reserve.rs:40); the oracle
//   scalar is 10^decimals() of the pool's oracle (pool.rs:102-110).
// Balances, rates and prices are never negative here, so bigint division
// (which truncates) is the floor.

import { mulCeil, mulFloor, SCALAR_12, SCALAR_7 } from "./auction.ts";

/** One reserve as Blend's get_reserve returns it (ReserveConfig and ReserveData fields used by the health factor). */
export type BlendReserve = { index: number; decimals: number; cFactor: bigint; lFactor: bigint; bRate: bigint; dRate: bigint };

/** A user's positions as Blend's get_positions returns them: reserve index to bToken (collateral) or dToken (liabilities) balance. */
export type BlendPositions = { collateral: Record<string | number, bigint>; liabilities: Record<string | number, bigint> };

export type PositionData = {
  /** Effective collateral (after c_factor) in oracle base units (USD for a USD oracle), oracle decimals. */
  collateralBase: bigint;
  /** Collateral before c_factor, same units. */
  collateralRaw: bigint;
  /** Effective liability (after l_factor), same units. */
  liabilityBase: bigint;
  /** Liability before l_factor: what the user owes, same units. */
  liabilityRaw: bigint;
  /** 10^oracle decimals. */
  scalar: bigint;
};

/**
 * One reserve's collateral in oracle base units: price.fixed_mul_floor(asset.fixed_mul_floor(c_factor, SCALAR_7), scalar)
 * (health_factor.rs:46-48, reserve.rs:201-204). c_factor comes first: applying the price first can floor one stroop lower.
 * `asset` is underlying (b_tokens already converted with b_rate, rounded down); `scalar` is 10^reserve decimals.
 */
export const collateralBaseOf = (price: bigint, asset: bigint, cFactor: bigint, scalar: bigint): bigint => mulFloor(price, mulFloor(asset, cFactor, SCALAR_7), scalar);

/**
 * One reserve's liability in oracle base units: price.fixed_mul_ceil(asset.fixed_div_ceil(l_factor, SCALAR_7), scalar)
 * (health_factor.rs:58-60, reserve.rs:191-194). l_factor comes first, as Blend does. `asset` is underlying debt (rounded up).
 */
export const liabilityBaseOf = (price: bigint, asset: bigint, lFactor: bigint, scalar: bigint): bigint => mulCeil(price, mulCeil(asset, SCALAR_7, lFactor), scalar);

/** health_factor.rs:81-84: collateral_base.fixed_div_floor(liability_base, oracle_scalar); undefined with no liability. */
export const hfOfBases = (collateralBase: bigint, liabilityBase: bigint, oracleScalar: bigint): bigint | undefined =>
  liabilityBase === 0n ? undefined : mulFloor(collateralBase, oracleScalar, liabilityBase);

/** The most underlying debt whose liabilityBaseOf is at most `liabilityBase` (the exact inverse, so the HF it gives never falls under the aim). */
export const maxLiabilityAsset = (liabilityBase: bigint, price: bigint, lFactor: bigint, scalar: bigint): bigint => mulFloor(mulFloor(liabilityBase, scalar, price), lFactor, SCALAR_7);

/** The least underlying collateral whose collateralBaseOf is at least `collateralBase` (the exact inverse). */
export const minCollateralAsset = (collateralBase: bigint, price: bigint, cFactor: bigint, scalar: bigint): bigint => mulCeil(mulCeil(collateralBase, scalar, price), SCALAR_7, cFactor);

/** Thrown when a reserve with a position has no price: Blend would fail the whole call (pool.rs:125-128). */
export class MissingPrice extends Error {}

/** health_factor.rs PositionData::calculate_from_positions. `prices` is keyed by reserve index, in the oracle's decimals. */
export function positionData(p: BlendPositions, reserves: readonly BlendReserve[], prices: ReadonlyMap<number, bigint>, oracleDecimals: number): PositionData {
  let collateralBase = 0n;
  let collateralRaw = 0n;
  let liabilityBase = 0n;
  let liabilityRaw = 0n;
  for (const r of reserves) {
    const b = BigInt(p.collateral[r.index] ?? 0n);
    const d = BigInt(p.liabilities[r.index] ?? 0n);
    if (b === 0n && d === 0n) continue;
    const price = prices.get(r.index);
    if (price === undefined) throw new MissingPrice(`no price for reserve ${r.index}`);
    const scalar = 10n ** BigInt(r.decimals);
    if (b > 0n) {
      const asset = mulFloor(b, r.bRate, SCALAR_12);
      collateralBase += collateralBaseOf(price, asset, r.cFactor, scalar);
      collateralRaw += mulFloor(price, asset, scalar);
    }
    if (d > 0n) {
      const asset = mulCeil(d, r.dRate, SCALAR_12);
      liabilityBase += liabilityBaseOf(price, asset, r.lFactor, scalar);
      liabilityRaw += mulCeil(price, asset, scalar);
    }
  }
  return { collateralBase, collateralRaw, liabilityBase, liabilityRaw, scalar: 10n ** BigInt(oracleDecimals) };
}

/** Blend's as_health_factor (oracle decimals), or undefined when there is no liability (Blend never computes it then, health_factor.rs:89,102). */
export function hfOf(d: PositionData): bigint | undefined {
  return hfOfBases(d.collateralBase, d.liabilityBase, d.scalar);
}
