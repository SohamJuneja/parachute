import assert from "node:assert/strict";
import { test } from "node:test";
import { type BlendReserve, hfOf, MissingPrice, positionData } from "./blend-health.ts";

const S7 = 10_000_000n;
const S12 = 1_000_000_000_000n;
// contracts/guard/src/health.rs tests: XLM and USDC reserves
const XLM: BlendReserve = { index: 0, decimals: 7, cFactor: 7_500_000n, lFactor: 0n, bRate: S12, dRate: S12 };
const USDC: BlendReserve = { index: 1, decimals: 7, cFactor: 9_000_000n, lFactor: 9_500_000n, bRate: S12, dRate: S12 };
const PRICES = new Map([[0, 3_000_000n], [1, S7]]);

test("same HF as health.rs spike_numbers (1.25)", () => {
  const d = positionData({ collateral: { 0: 10_000n * S7 }, liabilities: { 1: 1_710n * S7 } }, [XLM, USDC], PRICES, 7);
  assert.equal(hfOf(d), 12_500_000n);
  assert.equal(d.liabilityRaw, 1_710n * S7);
  assert.equal(d.collateralRaw, 3_000n * S7);
});

test("c_factor is applied before the price, as Blend does", () => {
  // 3 stroops of collateral at $0.50 with c_factor 0.75: Blend floors 3 * 0.75 = 2, then 2 * 0.5 = 1.
  // Price first would give floor(3 * 0.5) = 1, then floor(1 * 0.75) = 0.
  const d = positionData({ collateral: { 0: 3n }, liabilities: {} }, [XLM], new Map([[0, 5_000_000n]]), 7);
  assert.equal(d.collateralBase, 1n);
  assert.equal(hfOf(d), undefined);
});

test("reserve decimals and oracle decimals are separate scalars", () => {
  // a 6-decimal reserve priced by a 14-decimal oracle: 100 units of debt at $1 = 100 * 10^14 base units
  const six: BlendReserve = { index: 0, decimals: 6, cFactor: S7, lFactor: S7, bRate: S12, dRate: S12 };
  const d = positionData({ collateral: { 0: 200_000_000n }, liabilities: { 0: 100_000_000n } }, [six], new Map([[0, 10n ** 14n]]), 14);
  assert.equal(d.liabilityRaw, 100n * 10n ** 14n);
  assert.equal(hfOf(d), 2n * 10n ** 14n);
});

test("debt rounds up and accrued rates count", () => {
  // d_rate 1.1 on 3 dTokens: ceil(3.3) = 4
  const r = { ...USDC, dRate: 1_100_000_000_000n };
  const d = positionData({ collateral: {}, liabilities: { 1: 3n } }, [r], PRICES, 7);
  assert.equal(d.liabilityRaw, 4n);
  assert.equal(d.liabilityBase, 5n); // ceil(4 / 0.95) = 5
  assert.equal(hfOf(d), 0n);
});

test("a position on a reserve with no price throws, as Blend would", () => {
  assert.throws(() => positionData({ collateral: { 0: S7 }, liabilities: {} }, [XLM], new Map(), 7), MissingPrice);
});
