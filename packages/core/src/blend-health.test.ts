import assert from "node:assert/strict";
import { test } from "node:test";
import { type BlendReserve, hfOf, MissingPrice, positionData } from "./blend-health.ts";
import { hfFrom, type LoanMarket, maxDebtAt, minCollateralAt } from "./protect.ts";
import { DEMO_MARKET, positionFor, stressHf } from "./stress.ts";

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

// ---------- every HF in packages/core uses these steps ----------


const DEMO: LoanMarket = { cXlm: 7_500_000n, lPusd: 9_500_000n, bRateXlm: S12, dRatePusd: S12, xlmPrice: 3_000_000n, pusdPrice: S7, priceTime: 0n };
const floor = (x: bigint, y: bigint, z: bigint): bigint => (x * y) / z;
const ceil = (x: bigint, y: bigint, z: bigint): bigint => (x * y + z - 1n) / z;
/** The order market.ts and protect.ts used before: the price first, then c_factor and l_factor. Not Blend's. */
const priceFirstHf = (c: bigint, d: bigint, m: LoanMarket): bigint =>
  floor(floor(floor(c, m.xlmPrice, S7), m.cXlm, S7), S7, ceil(ceil(d, m.pusdPrice, S7), S7, m.lPusd));
const demoReserves = (m: LoanMarket): BlendReserve[] => [
  { ...XLM, cFactor: m.cXlm, bRate: m.bRateXlm },
  { ...USDC, lFactor: m.lPusd, dRate: m.dRatePusd },
];
const blendHf = (bXlm: bigint, dPusd: bigint, m: LoanMarket): bigint | undefined =>
  hfOf(positionData({ collateral: { 0: bXlm }, liabilities: { 1: dPusd } }, demoReserves(m), new Map([[0, m.xlmPrice], [1, m.pusdPrice]]), 7));

test("at the trigger, the old order said 1.2000000 and Blend says 1.1999999: the rescue is due", () => {
  // 9,999.9965278 XLM at $0.2880001 against 1,710 PUSD at $1 on the demo pool (c 0.75, l 0.95).
  // Blend: floor(9,999.9965278 * 0.75) = 7,499.9973958 effective XLM, times $0.2880001 = 2,159.9999999 (floored);
  // liability ceil(1,710 / 0.95) = 1,800; HF floor(2,159.9999999 / 1,800) = 1.1999999.
  // Price first: floor(9,999.9965278 * 0.2880001) = 2,880.0000000, times 0.75 = 2,160.0000000; HF 1.2000000.
  const m = { ...DEMO, xlmPrice: 2_880_001n };
  const c = 99_999_965_278n;
  const d = 1_710n * S7;
  assert.equal(priceFirstHf(c, d, m), 12_000_000n);
  assert.equal(blendHf(c, d, m), 11_999_999n);
  assert.equal(hfFrom(c, d, m), 11_999_999n);
  assert.equal(stressHf(m.xlmPrice, positionFor({ collateralXlm: c, debtPusd: d, reservePusd: 0n, trigger: 0n, target: 0n, cap: 0n }, DEMO_MARKET), DEMO_MARKET), 11_999_999n);
});

test("the orders differ by one stroop the other way with PUSD off $1 (liability side)", () => {
  // 10,027.2388350 XLM at $0.3540857 against 1,987.7110028 PUSD at $0.9991850
  const m = { ...DEMO, xlmPrice: 3_540_857n, pusdPrice: 9_991_850n };
  const c = 100_272_388_350n;
  const d = 19_877_110_028n;
  assert.equal(priceFirstHf(c, d, m), 12_737_243n);
  assert.equal(blendHf(c, d, m), 12_737_244n);
  assert.equal(hfFrom(c, d, m), 12_737_244n);
});

/** A small deterministic generator, so a failure names its inputs. */
function* loans(n: number): Generator<{ c: bigint; d: bigint; m: LoanMarket }> {
  let x = 0x9e3779b9n;
  const next = (mod: bigint): bigint => {
    x = (x * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    return (x >> 16n) % mod;
  };
  for (let i = 0; i < n; i++) {
    const m: LoanMarket = {
      cXlm: 5_000_000n + next(4_500_000n),
      lPusd: 7_000_000n + next(3_000_001n),
      bRateXlm: S12 + next(S12 / 5n),
      dRatePusd: S12 + next(S12 / 5n),
      xlmPrice: 1_000_000n + next(4_000_000n),
      pusdPrice: 9_900_000n + next(200_000n),
      priceTime: 0n,
    };
    yield { c: 1n + next(100_000n * S7), d: 1n + next(5_000n * S7), m };
  }
}

test("hfFrom, stressHf and positionData agree on 20,000 loans; the old order differs on some of them", () => {
  let differ = 0;
  for (const { c, d, m } of loans(20_000)) {
    // positionData starts from tokens; at rates of 1.0 tokens are the underlying amounts
    const flat = { ...m, bRateXlm: S12, dRatePusd: S12 };
    const want = blendHf(c, d, flat)!;
    assert.equal(hfFrom(c, d, m), want, `hfFrom ${c} ${d} ${JSON.stringify(m, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
    const sm = { cXlm: m.cXlm, lPusd: m.lPusd, bRateXlm: m.bRateXlm, dRatePusd: m.dRatePusd, pusdPrice: m.pusdPrice };
    const p = { bXlm: c, dPusd: d, reserve: 0n };
    assert.equal(stressHf(m.xlmPrice, p, sm), blendHf(c, d, m), `stressHf ${c} ${d}`);
    if (priceFirstHf(c, d, flat) !== want) differ++;
  }
  assert.ok(differ > 0, "the sample should include loans where the orders differ");
});

test("maxDebtAt and minCollateralAt are exact inverses of hfFrom", () => {
  for (const { c, d, m } of loans(5_000)) {
    const hf = 10_100_000n + (c % 10_000_000n);
    const debt = maxDebtAt(c, hf, m);
    if (debt > 0n) assert.ok(hfFrom(c, debt, m) >= hf, `maxDebtAt ${c} ${hf}`);
    assert.ok(hfFrom(c, debt + 1n, m) < hf, `maxDebtAt + 1 ${c} ${hf}`);
    const coll = minCollateralAt(d, hf, m);
    assert.ok(hfFrom(coll, d, m) >= hf, `minCollateralAt ${d} ${hf}`);
    assert.ok(hfFrom(coll - 1n, d, m) < hf, `minCollateralAt - 1 ${d} ${hf}`);
  }
});
