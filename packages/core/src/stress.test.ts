// npm test: the stress model on the demo loan (10,000 XLM, 1,710 PUSD debt, 400 PUSD
// reserve, trigger 1.05, target 1.15, cap 500, demo pool factors, rates 1.0).
// contracts/guard/tests/rescue_auth.rs `stress_model_matches_guard_and_blend`
// replays these exact numbers against the guard and the Blend v2 pool wasm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EST_RESCUE_NETWORK_FEE, NotWorthIt, rescueWorth } from "./economics.ts";
import { DEMO_MARKET, feeBps, liquidatable, positionFor, rescuesNeed, stateAt, stressHf, stressTest } from "./stress.ts";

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
    // The reserve runs short: the keeper sends its exact max, reserve - fee,
    // 114.64 PUSD, which lifts HF to 1.1418, not 1.15, and spends the reserve.
    [2_100_792n, 10_499_997n, 11_418_236n, 25n, 1_146_398_674n, 2_578_752n, 2_865_996n, 0n, 13_108_979_150n],
  ]);
  assert.deepEqual(
    s.rescues.map((r) => r.limitedBy),
    ["need", "need", "reserve"],
  );
  // Each fee pays for the network fee (30,078 stroops of XLM) many times over.
  assert.ok(s.rescues.every((r) => r.worthIt));
  assert.deepEqual(s.sent, s.rescues);
  // Without Parachute: liquidatable once 7,500 * p < 1,800 (debt / l_factor), i.e. below $0.24.
  assert.equal(s.liquidationPriceWithout, 2_399_999n);
  // With it: 1,310.8979150 PUSD left, liquidatable below 1,310.8979150 / 0.95 / 7,500.
  assert.equal(s.liquidationPrice, 1_839_856n);
  assert.equal(s.end.reserve, 0n);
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
  assert.equal(low.rescuesDone, 3);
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

test("keeper economics: fee against 1.5x the network fee, in USD", () => {
  // 0.0045117 XLM at $0.20 is $0.00090234; 1.5x is $0.00135351.
  const net = 45_117n;
  assert.equal(rescueWorth(13_536n, net, 2_000_000n, S7).worth, true);
  assert.equal(rescueWorth(13_535n, net, 2_000_000n, S7).worth, false);
  const w = rescueWorth(13_535n, net, 2_000_000n, S7);
  assert.equal(w.feeUsd, 13_535n);
  assert.equal(w.costUsd, 9_023n);
  assert.match(new NotWorthIt(w, "x").message, /^skipped: not worth it \(x\)$/);
});

test("stress: a dust rescue no keeper will send is listed, not applied", () => {
  // 0.01 PUSD of reserve: the rescue would earn 0.0000224 PUSD for 0.0030078 XLM of network fee.
  const s = stressTest({ ...DEMO, reservePusd: 100_000n });
  assert.equal(s.rescues.length, 1);
  const r = s.rescues[0]!;
  assert.equal(r.worthIt, false);
  assert.equal(r.fee, 224n);
  assert.equal(r.networkFeeUsd, (EST_RESCUE_NETWORK_FEE * r.price) / S7);
  assert.equal(s.sent.length, 0);
  // Even at the fee curve's top before Blend can liquidate it never pays: nothing changes.
  assert.equal(s.liquidationPrice, s.liquidationPriceWithout);
  assert.equal(s.end.reserve, 100_000n);
  assert.equal(stateAt(s, r.price).rescuesDone, 0);
});

test("stress: a small capped rescue waits for a fee rate that pays", () => {
  // Cap 0.4 PUSD: at 25 bps the fee is 0.0009 PUSD, under 1.5x the network fee.
  const s = stressTest({ ...DEMO, cap: 4_000_000n }, DEMO_MARKET, 6);
  assert.deepEqual(
    s.rescues.map((r) => [r.price, r.bps, r.fee, r.worthIt]),
    [
      [2_519_999n, 25n, 9_000n, false],
      [2_515_201n, 32n, 11_520n, true],
      [2_519_410n, 25n, 9_000n, false],
      [2_514_612n, 32n, 11_520n, true],
      [2_518_821n, 25n, 9_000n, false],
      [2_514_024n, 32n, 11_520n, true],
    ],
  );
  // The one it sends pays: one bps-step higher than the one it skips.
  for (const r of s.sent) assert.ok(r.fee * 2n >= ((EST_RESCUE_NETWORK_FEE * r.price) / S7) * 3n);
  assert.equal(s.sent.length, 3);
});

test("rescuesNeed: the first two rescues' repay plus fee; a reserve of exactly that pays both in full, half of the second does not", () => {
  const S7 = 10_000_000n;
  // The keeper drill's loan: 10,000 XLM, 1,710 PUSD, trigger 1.05, target 1.15, cap 500.
  const loan = { collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 };
  const need = rescuesNeed(loan, DEMO_MARKET);
  const free = stressTest({ ...loan, reservePusd: 10n ** 15n }, DEMO_MARKET).sent;
  assert.equal(need, free[0]!.amount + free[0]!.fee + free[1]!.amount + free[1]!.fee);
  assert.equal(rescuesNeed(loan, DEMO_MARKET, 1), free[0]!.amount + free[0]!.fee);
  assert.ok(need < loan.debtPusd / 2n, `two rescues need ${need}, far less than the ${loan.debtPusd} loan`);
  const exact = stressTest({ ...loan, reservePusd: need }, DEMO_MARKET).sent;
  // Both repay their full need. When the quote comes up a few stroops short of the need, the keeper takes the max, which can be a hair above it.
  for (const i of [0, 1]) {
    assert.equal(exact[i]!.limitedBy, "need");
    assert.ok(exact[i]!.amount >= free[i]!.amount);
  }
  assert.ok(exact[1]!.reserveAfter >= 0n);
  const short = stressTest({ ...loan, reservePusd: free[0]!.amount + free[0]!.fee + free[1]!.amount / 2n }, DEMO_MARKET).sent;
  assert.equal(short[1]!.limitedBy, "reserve", "half the second rescue's need: it repays only what the reserve covers");
  assert.equal(rescuesNeed({ ...loan, debtPusd: 0n }, DEMO_MARKET), 0n);
});
