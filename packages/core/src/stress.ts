// Stress test: what a falling XLM price does to one XLM-collateral, PUSD-debt
// loan under Parachute, with the contracts' own integer math. Nothing here is
// approximated: every value is the one the guard and Blend would compute.
//
// Mirrors:
// - Blend v2.0.0 health (pool/src/pool/health_factor.rs:27-84): collateral base
//   = price * floor(floor(b * b_rate / 1e12) * c_factor / 1e7) / 1e7 (down),
//   liability base = price * ceil(ceil(d * d_rate / 1e12) * 1e7 / l_factor) / 1e7 (up);
//   token conversions reserve.rs:174-235 (supply rounds down, borrow up, repay burns down).
// - Blend's liquidation condition: an auction can be created only when
//   liability_base > collateral_base (pool/src/auctions/user_liquidation_auction.rs:49-52).
// - The guard (contracts/guard/src/lib.rs): `needed` (closed form plus up to 16
//   one-stroop refinements), `quote` (amount = min(needed, cap, affordable)),
//   `max_affordable`, suggested fee = 90% of the curve's bound, the fee curve in
//   fee.rs (25 bps at the trigger to 200 bps at HF 1.0000100), and `rescue`'s
//   outcome rule: HF after must be above HF before, and must reach the trigger
//   unless the amount is the most the rescue may use, min(cap, balance - fee,
//   needed * 1.01); otherwise RescueTooSmall (317) and nothing is sent.
// - The keeper in rescuer.ts: the needed amount when the cap and the reserve
//   allow it, otherwise exactly that max, with the suggested fee; and it skips a
//   rescue whose fee is worth less than 1.5x its network fee (economics.ts).
//
// Assumptions, stated in the UI: the price falls in 0.0000001 steps and a keeper
// rescues at the first price where HF is below the trigger; only XLM moves (PUSD
// stays at its oracle price); b_rate and d_rate stay as given (no interest while
// the price falls); the oracle and both reserves use 7 decimals, as on testnet;
// a rescue's network fee is `networkFeeXlm` (default: the recorded rescue's).

import { collateralBaseOf, hfOfBases, liabilityBaseOf } from "./blend-health.ts";
import { EST_RESCUE_NETWORK_FEE, rescueWorth } from "./economics.ts";

const S7 = 10_000_000n;
const S12 = 1_000_000_000_000n;
/** Oracle scalar and reserve scalar: 7 decimals (demo oracle and both reserves). */
const OS = S7;
const RS = S7;

export const HF_FLOOR = 10_000_100n;
const MIN_FEE_BPS = 25n;
const MAX_FEE_BPS = 200n;
const BPS = 10_000n;
const REFINE_STEPS = 16;
const SUGGESTED_FEE_PCT = 90n;
/** lib.rs NEEDED_SLACK_BPS */
const NEEDED_SLACK_BPS = 100n;

const floor = (x: bigint, y: bigint, z: bigint): bigint => (x * y) / z;
const ceil = (x: bigint, y: bigint, z: bigint): bigint => {
  const p = x * y;
  return p <= 0n ? p / z : (p + z - 1n) / z;
};
const min = (...v: bigint[]): bigint => v.reduce((a, b) => (b < a ? b : a));

/** Reserve factors, rates and the PUSD price (7 decimals; rates 12). */
export type StressMarket = { cXlm: bigint; lPusd: bigint; bRateXlm: bigint; dRatePusd: bigint; pusdPrice: bigint };

/** The demo pool before any interest: c 0.75 for XLM, l 0.95 for PUSD (scripts/setup-testnet.ts:270-271), rates at 1.0 (Blend pool/src/pool/config.rs:138-139), PUSD $1. */
export const DEMO_MARKET: StressMarket = { cXlm: 7_500_000n, lPusd: 9_500_000n, bRateXlm: S12, dRatePusd: S12, pusdPrice: S7 };

/** Amounts in the asset (7 decimals), HF settings in 7 decimals. */
export type StressInput = {
  collateralXlm: bigint;
  debtPusd: bigint;
  reservePusd: bigint;
  trigger: bigint;
  target: bigint;
  cap: bigint;
  /** network fee of one rescue in XLM (7 decimals); default EST_RESCUE_NETWORK_FEE */
  networkFeeXlm?: bigint;
};

/** Blend positions in tokens, plus the PUSD the account holds. */
export type StressPosition = { bXlm: bigint; dPusd: bigint; reserve: bigint };

/** Supply rounds the bTokens down (reserve.rs:234-236), borrow rounds the dTokens up (reserve.rs:210-212). */
export function positionFor(i: StressInput, m: StressMarket): StressPosition {
  return { bXlm: floor(i.collateralXlm, S12, m.bRateXlm), dPusd: ceil(i.debtPusd, S12, m.dRatePusd), reserve: i.reservePusd };
}

/** Collateral and liability base with blend-health.ts's per-reserve steps (c_factor and l_factor before the price). */
function bases(price: bigint, p: StressPosition, m: StressMarket): { c: bigint; l: bigint } {
  const c = collateralBaseOf(price, floor(p.bXlm, m.bRateXlm, S12), m.cXlm, RS);
  const l = p.dPusd > 0n ? liabilityBaseOf(m.pusdPrice, ceil(p.dPusd, m.dRatePusd, S12), m.lPusd, RS) : 0n;
  return { c, l };
}

/** The guard's HF (7 decimals) at XLM `price`; null with no debt. */
export function stressHf(price: bigint, p: StressPosition, m: StressMarket): bigint | null {
  const { c, l } = bases(price, p, m);
  return hfOfBases(c, l, OS) ?? null;
}

/** True when Blend would accept a user-liquidation auction at `price`. */
export function liquidatable(price: bigint, p: StressPosition, m: StressMarket): boolean {
  const { c, l } = bases(price, p, m);
  return l > c;
}

export const debtOf = (p: StressPosition, m: StressMarket): bigint => ceil(p.dPusd, m.dRatePusd, S12);
export const collateralOf = (p: StressPosition, m: StressMarket): bigint => floor(p.bXlm, m.bRateXlm, S12);

/** fee.rs fee_bps. */
export function feeBps(hf: bigint, trigger: bigint): bigint {
  if (trigger <= HF_FLOOR || hf <= HF_FLOOR) return MAX_FEE_BPS;
  if (hf >= trigger) return MIN_FEE_BPS;
  return MIN_FEE_BPS + ((MAX_FEE_BPS - MIN_FEE_BPS) * (trigger - hf)) / (trigger - HF_FLOOR);
}

/** lib.rs max_affordable: largest a with a + fee(a) <= balance. */
function maxAffordable(balance: bigint, bps: bigint): bigint {
  if (balance <= 0n) return 0n;
  let a = floor(balance, BPS, BPS + bps);
  for (let i = 0; i < 4; i++) {
    if (a + floor(a, bps, BPS) <= balance) break;
    a -= 1n;
  }
  return a;
}

const afterRepay = (p: StressPosition, amount: bigint, m: StressMarket): StressPosition => {
  const burnt = floor(amount, S12, m.dRatePusd);
  return { ...p, dPusd: p.dPusd > burnt ? p.dPusd - burnt : 0n };
};

/** lib.rs Snapshot::needed: the repay that brings HF to `target`, at most what is owed. */
function needed(price: bigint, p: StressPosition, target: bigint, m: StressMarket): bigint {
  const { c, l } = bases(price, p, m);
  const targetL = floor(c, OS, target);
  const delta = l - targetL;
  if (delta <= 0n) return 0n;
  const effAsset = ceil(delta, RS, m.pusdPrice);
  const estimate = ceil(effAsset, m.lPusd, S7);
  const owed = debtOf(p, m);
  const hi = owed > 1n ? owed : 1n;
  let r = estimate < 1n ? 1n : estimate > hi ? hi : estimate;
  for (let steps = 0; r < owed && steps < REFINE_STEPS && (stressHf(price, afterRepay(p, r, m), m) ?? 2n ** 127n) < target; steps++) r += 1n;
  return r;
}

export type StressRescue = {
  /** XLM price (7 decimals) the rescue fires at */
  price: bigint;
  hfBefore: bigint;
  /** HF after the rescue at the same price (null: no debt left) */
  hfAfter: bigint | null;
  bps: bigint;
  /** PUSD repaid */
  amount: bigint;
  /** fee the keeper names: 90% of the curve's bound (lib.rs SUGGESTED_FEE_PCT) */
  fee: bigint;
  /** the curve's bound: amount * bps / 10000 */
  maxFee: bigint;
  reserveAfter: bigint;
  debtAfter: bigint;
  /** what set the amount: the repay to the target, the cap, or what the reserve can pay with its fee */
  limitedBy: "need" | "cap" | "reserve";
  /** false: the fee is worth less than 1.5x the network fee, so no keeper sends it (it is not applied) */
  worthIt: boolean;
  /** fee and network fee in USD (7 decimals) at this price */
  feeUsd: bigint;
  networkFeeUsd: bigint;
};

type RescueCfg = Pick<StressInput, "trigger" | "target" | "cap"> & { networkFeeXlm: bigint };

/**
 * guard.quote at `price`, then the rescue our keeper builds (rescuer.ts prepare)
 * and whether it pays (economics.ts). null when the guard would refuse it:
 * HfAboveTrigger, NothingToRepay, or RescueTooSmall (no HF gain, or short of
 * the trigger below the max).
 */
export function rescueAt(price: bigint, p: StressPosition, cfg: RescueCfg, m: StressMarket): { r: StressRescue; next: StressPosition } | null {
  const hf = stressHf(price, p, m);
  if (hf === null || hf >= cfg.trigger) return null; // NoDebt, HfAboveTrigger
  const need = needed(price, p, cfg.target, m);
  const bps = feeBps(hf, cfg.trigger);
  const affordable = maxAffordable(p.reserve, bps);
  const quoted = min(need, cfg.cap, affordable);
  if (quoted <= 0n) return null; // NothingToRepay
  const fee = (floor(quoted, bps, BPS) * SUGGESTED_FEE_PCT) / 100n;
  // The keeper: the need, or when the cap or the reserve stops short of it, exactly the max.
  const bound = floor(need, BPS + NEEDED_SLACK_BPS, BPS);
  const max = min(cfg.cap, p.reserve - fee, bound);
  const amount = need > quoted ? max : need;
  const limitedBy = amount >= need ? "need" : amount === cfg.cap ? "cap" : "reserve";
  const maxFee = floor(amount, bps, BPS);
  const repaid = afterRepay(p, amount, m);
  const predicted = stressHf(price, repaid, m);
  // RescueTooSmall 317 (lib.rs rescue): a Repay that burns no dTokens is no HF gain.
  if (predicted !== null && (predicted <= hf || (predicted < cfg.trigger && amount !== max))) return null;
  const next = { ...repaid, reserve: p.reserve - amount - fee };
  const w = rescueWorth(fee, cfg.networkFeeXlm, price, m.pusdPrice);
  return {
    r: {
      price, hfBefore: hf, hfAfter: predicted, bps, amount, fee, maxFee, reserveAfter: next.reserve, debtAfter: debtOf(next, m), limitedBy,
      worthIt: w.worth, feeUsd: w.feeUsd, networkFeeUsd: w.costUsd,
    },
    next,
  };
}

/** The highest price in [0, 2^62] for which `low(price)` holds; `low` must hold at 0 and be monotone. */
function highestWhere(low: (price: bigint) => boolean): bigint {
  let hi = S7;
  while (low(hi) && hi < 2n ** 62n) hi *= 2n;
  if (low(hi)) return hi;
  let lo = 0n; // low(lo) holds, low(hi) does not
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (low(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

export type StressResult = {
  start: StressPosition;
  /** HF at each price is computed from this market */
  market: StressMarket;
  /** highest price where HF is below the trigger: the first rescue fires here (null: no debt) */
  firstRescuePrice: bigint | null;
  rescues: StressRescue[];
  /** rescues a keeper sends (worthIt) */
  sent: StressRescue[];
  /** reserve and debt after the last rescue sent */
  end: StressPosition;
  /** highest price where Blend could liquidate: with Parachute (after every rescue) and without it */
  liquidationPrice: bigint | null;
  liquidationPriceWithout: bigint | null;
};

/**
 * Walks the price down from the trigger, rescue by rescue, until the guard
 * refuses one or Blend could liquidate first. A rescue that does not pay is
 * listed (worthIt false) and not applied; the walk goes on at the highest lower
 * price where it pays, if that is above Blend's liquidation price.
 */
export function stressTest(i: StressInput, m: StressMarket = DEMO_MARKET, maxRescues = 500): StressResult {
  const start = positionFor(i, m);
  const cfg: RescueCfg = { trigger: i.trigger, target: i.target, cap: i.cap, networkFeeXlm: i.networkFeeXlm ?? EST_RESCUE_NETWORK_FEE };
  const below = (p: StressPosition) => highestWhere((x) => (stressHf(x, p, m) ?? 2n ** 127n) < cfg.trigger);
  const liq = (p: StressPosition) => (p.dPusd > 0n ? highestWhere((x) => liquidatable(x, p, m)) : null);
  if (start.dPusd === 0n) return { start, market: m, firstRescuePrice: null, rescues: [], sent: [], end: start, liquidationPrice: null, liquidationPriceWithout: null };

  const rescues: StressRescue[] = [];
  let pos = start;
  while (rescues.length < maxRescues && pos.dPusd > 0n) {
    // A rescue only raises HF, so the next one fires at this price or lower.
    const at = below(pos);
    let step = rescueAt(at, pos, cfg, m);
    if (!step) break;
    if (!step.r.worthIt) {
      rescues.push(step.r);
      // Lower prices raise the fee rate and cheapen the network fee in USD:
      // the highest price above Blend's liquidation price where it pays.
      const floorPrice = (liq(pos) ?? -1n) + 1n;
      const pays = (x: bigint) => rescueAt(x, pos, cfg, m)?.r.worthIt === true;
      if (floorPrice >= at || !pays(floorPrice)) break;
      let lo = floorPrice;
      let hi = at;
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (pays(mid)) lo = mid;
        else hi = mid;
      }
      step = rescueAt(lo, pos, cfg, m)!;
    }
    rescues.push(step.r);
    pos = step.next;
  }
  const sent = rescues.filter((r) => r.worthIt);
  return { start, market: m, firstRescuePrice: below(start), rescues, sent, end: pos, liquidationPrice: liq(pos), liquidationPriceWithout: liq(start) };
}

/**
 * What the next rescue takes from the reserve (repay plus the fee a keeper
 * names), with the reserve unbounded: guard.quote at the highest price where HF
 * is under the trigger, then the rescue our keeper builds (rescueAt). The cap
 * still applies. null with no debt, or when the guard would refuse it. The
 * alerts service compares the reserve with it ("reserve below what one rescue
 * needs").
 */
export function oneRescueNeed(p: Omit<StressPosition, "reserve">, cfg: Pick<StressInput, "trigger" | "target" | "cap">, m: StressMarket): bigint | null {
  if (p.dPusd === 0n) return null;
  const pos: StressPosition = { ...p, reserve: 2n ** 100n };
  const at = highestWhere((x) => (stressHf(x, pos, m) ?? 2n ** 127n) < cfg.trigger);
  const step = rescueAt(at, pos, { ...cfg, networkFeeXlm: EST_RESCUE_NETWORK_FEE }, m);
  return step ? step.r.amount + step.r.fee : null;
}

/**
 * What the first `n` rescues a keeper sends take from the reserve (repay plus
 * fee), if XLM keeps falling: the stress walk with the reserve unbounded, so
 * no rescue is cut short by it. 0 with no debt. /protect suggests it as the
 * reserve (n = 2).
 */
export function rescuesNeed(i: Omit<StressInput, "reservePusd">, m: StressMarket = DEMO_MARKET, n = 2): bigint {
  return stressTest({ ...i, reservePusd: 2n ** 100n }, m, 10 * n)
    .sent.slice(0, n)
    .reduce((a, r) => a + r.amount + r.fee, 0n);
}

/** The loan at XLM `price` after every rescue that fired at that price or above. */
export function stateAt(s: StressResult, price: bigint): { hf: bigint | null; debt: bigint; reserve: bigint; rescuesDone: number; liquidatable: boolean } {
  let pos = s.start;
  let n = 0;
  for (const r of s.sent) {
    if (r.price < price) break;
    pos = { bXlm: pos.bXlm, dPusd: pos.dPusd - floor(r.amount, S12, s.market.dRatePusd), reserve: r.reserveAfter };
    if (pos.dPusd < 0n) pos.dPusd = 0n;
    n++;
  }
  return { hf: stressHf(price, pos, s.market), debt: debtOf(pos, s.market), reserve: pos.reserve, rescuesDone: n, liquidatable: pos.dPusd > 0n && liquidatable(price, pos, s.market) };
}
