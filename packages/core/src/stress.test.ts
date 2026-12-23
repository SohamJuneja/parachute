// npm test: the stress model on the demo loan (10,000 XLM, 1,710 PUSD debt, 400 PUSD
// reserve, trigger 1.05, target 1.15, cap 500, demo pool factors, rates 1.0).
// contracts/guard/tests/rescue_auth.rs `stress_model_matches_guard_and_blend`
// replays these exact numbers against the guard and the Blend v2 pool wasm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { coveredRescues, DEMO_MARKET, feeBps, liquidatable, positionFor, stateAt, stressHf, stressTest } from "./stress.ts";

const S7 = 10_000_000n;
const DEMO = { collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, reservePusd: 400n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 };

test("stress: the demo loan, rescue by rescue", () => {
  const s = stressTest(DEMO);
  // HF < 1.05 once 7,500 * p < 1.05 * 1,800, i.e. below $0.252.
  assert.equal(s.firstRescuePrice, 2_519_999n);
  const rows = s.rescues.map((r) => [r.price, r.hfBefore, r.hfAfter, r.bps, r.amount, r.fee, r.maxFee, r.reserveAfter, r.debtAfter]);
  assert.deepEqual(rows, [
    [2_519_999n, 10_499_995n, 11_500_000n, 25n, 1_486_962_719n, 3_345_665n, 3_717_406n, 2_509_691_616n, 15_613_037_281n],
    [2_300_868n, 10_499_997n, 11_500_000n, 25n, 1_357_659_457n, 3_054_733n, 3_394_148n, 1_148_977_426n, 14_255_377_824n],
    // The reserve runs short: 114.61 PUSD lifts HF to 1.1418, not 1.15.
    [2_100_792n, 10_499_997n, 11_417_987n, 25n, 1_146_112_145n, 2_578_752n, 2_865_280n, 286_529n, 13_109_265_679n],
    // Leftover the guard still accepts and the keeper (no minimum fee) still sends.
    [1_931_891n, 10_499_995n, 10_500_224n, 25n, 285_814n, 642n, 714n, 73n, 13_108_979_865n],
    [1_931_849n, 10_499_996n, 10_499_996n, 25n, 72n, 0n, 0n, 1n, 13_108_979_793n],
  ]);
  assert.deepEqual(
    s.rescues.map((r) => r.limitedBy),
    ["need", "need", "reserve", "reserve", "reserve"],
  );
  const { covered, leftover } = coveredRescues(s);
  assert.equal(covered.length, 3);
  assert.equal(leftover.length, 2);
  // Without Parachute: liquidatable once 7,500 * p < 1,800 (debt / l_factor), i.e. below $0.24.
  assert.equal(s.liquidationPriceWithout, 2_399_999n);
  // With it: 1,310.8979793 PUSD left, liquidatable below 1,310.8979793 / 0.95 / 7,500.
  assert.equal(s.liquidationPrice, 1_839_856n);
  assert.equal(s.end.reserve, 1n);
  // Every PUSD of the reserve went to a repay or a fee.
  const spent = s.rescues.reduce((a, r) => a + r.amount + r.fee, 0n);
  assert.equal(spent + s.end.reserve, DEMO.reservePusd);
});

test("stress: levels are exact to the stroop", () => {
  const s = stressTest(DEMO);
  const p0 = positionFor(DEMO, DEMO_MARKET);
  assert.ok(stressHf(s.firstRescuePrice!, p0, DEMO_MARKET)! < DEMO.trigger);
  assert.ok(stressHf(s.firstRescuePrice! + 1n, p0, DEMO_MARKET)! >= DEMO.trigger);
  assert.ok(liquidatable(s.liquidationPriceWithout!, p0, DEMO_MARKET));
  assert.ok(!liquidatable(s.liquidationPriceWithout! + 1n, p0, DEMO_MARKET));
  assert.ok(liquidatable(s.liquidationPrice!, s.end, DEMO_MARKET));
  assert.ok(!liquidatable(s.liquidationPrice! + 1n, s.end, DEMO_MARKET));
});

test("stress: the slider state follows the rescues", () => {
  const s = stressTest(DEMO);
  const top = stateAt(s, 3_000_000n);
  assert.equal(top.rescuesDone, 0);
  assert.equal(top.hf, 12_500_000n);
  assert.equal(top.debt, 1_710n * S7);
  const mid = stateAt(s, 2_300_868n);
  assert.equal(mid.rescuesDone, 2);
  assert.equal(mid.reserve, 1_148_977_426n);
  assert.equal(mid.hf, 11_500_000n);
  const low = stateAt(s, 1_839_856n);
  assert.equal(low.rescuesDone, 5);
  assert.ok(low.liquidatable);
  assert.ok(!stateAt(s, 1_839_857n).liquidatable);
});

test("stress: fee curve matches fee.rs", () => {
  assert.equal(feeBps(10_500_000n, 10_500_000n), 25n);
  assert.equal(feeBps(10_250_050n, 10_500_000n), 112n);
  assert.equal(feeBps(10_191_530n, 10_500_000n), 132n);
  assert.equal(feeBps(10_000_100n, 10_500_000n), 200n);
});

test("stress: a cap below the need gives smaller, more frequent rescues", () => {
  const capped = stressTest({ ...DEMO, cap: 50n * S7 });
  assert.equal(capped.rescues[0]!.amount, 50n * S7);
  assert.ok(capped.rescues[0]!.hfAfter! < DEMO.target, "a capped rescue stops short of the target");
  assert.ok(capped.rescues.every((r) => r.amount <= 50n * S7));
  assert.equal(capped.rescues[0]!.limitedBy, "cap");
  assert.ok(capped.rescues[1]!.price < capped.rescues[0]!.price);
  assert.ok(capped.rescues.length > stressTest(DEMO).rescues.length);
});

test("stress: no debt, no rescue", () => {
  const s = stressTest({ ...DEMO, debtPusd: 0n });
  assert.equal(s.firstRescuePrice, null);
  assert.equal(s.rescues.length, 0);
  assert.equal(s.liquidationPrice, null);
});
