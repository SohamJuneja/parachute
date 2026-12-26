// npm test: the migration planner (no network). Market: the demo pool's XLM
// (c 0.75) at $0.30 and PUSD (l 0.95) at $1, fresh rates (setup-testnet.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CannotMigrate, MAX_MIGRATE_STEPS, MIGRATE_FLOOR, type MigrateBook, planMigrateTx, planMigration, stepsFor } from "./migrate.ts";
import { hfFrom, type LoanMarket } from "./protect.ts";

const S7 = 10_000_000n;
const m: LoanMarket = { cXlm: 7_500_000n, lPusd: 9_500_000n, bRateXlm: 1_000_000_000_000n, dRatePusd: 1_000_000_000_000n, xlmPrice: 3_000_000n, pusdPrice: S7, priceTime: 0n };
/** 10,000 XLM borrowed to `hf`: debt = 2,137.5 / hf PUSD. */
const book = (hf: number): MigrateBook => ({ wc: 10_000n * S7, wd: BigInt(Math.floor((2137.5 / hf) * 1e7)) - 1n, ac: 0n, ad: 0n });

test("steps about f / (H - f)", () => {
  assert.equal(stepsFor(12_000_000n), 6);
  assert.equal(stepsFor(11_000_000n), 12);
  assert.equal(stepsFor(10_500_000n), 26);
  assert.equal(stepsFor(MIGRATE_FLOOR), Infinity);
});

test("HF 1.2 moves in one transaction of 6 steps", () => {
  const txs = planMigration(book(1.2), 0n, m);
  assert.equal(txs.length, 1);
  assert.equal(txs[0]!.steps.length, 6);
  assert.equal(txs[0]!.last, null);
  assert.equal(txs[0]!.end.wc, 0n);
  assert.equal(txs[0]!.end.wd, 0n);
  assert.equal(txs[0]!.end.ac, 10_000n * S7);
});

test("HF 1.05 splits into 4 transactions, both loans near 1.05 between them", () => {
  const b = book(1.05);
  const combined = hfFrom(b.wc, b.wd, m);
  const txs = planMigration(b, 0n, m);
  assert.deepEqual(txs.map((t) => t.steps.length), [8, 8, 8, 2]);
  for (const t of txs.slice(0, -1)) {
    assert.ok(t.steps.length <= MAX_MIGRATE_STEPS);
    assert.ok(t.walletHfAfter >= MIGRATE_FLOOR && t.accountHfAfter >= MIGRATE_FLOOR);
    assert.ok(t.walletHfAfter >= t.minHf && t.accountHfAfter >= t.minHf, "the migrator's end check passes");
    for (const hf of [t.walletHfAfter, t.accountHfAfter]) assert.ok(hf > combined - 50_000n && hf < combined + 50_000n, `${hf} near ${combined}`);
  }
  const end = txs.at(-1)!.end;
  assert.equal(end.wc + end.wd, 0n);
  assert.equal(end.ac, b.wc);
  assert.ok(end.ad >= b.wd && end.ad - b.wd < S7, "the account owes the debt plus the borrow margins");
});

test("a wallet holding the debt moves in one pass", () => {
  const b = book(1.05);
  const txs = planMigration(b, b.wd * 2n, m);
  assert.equal(txs.length, 1);
  assert.equal(txs[0]!.steps.length, 0);
  assert.ok(txs[0]!.ownRepay > b.wd);
  // holding a little less than the debt plus margin is the step plan
  assert.equal(planMigration(b, b.wd, m).length, 4);
});

test("a wallet at or under the floor is refused", () => {
  assert.throws(() => planMigrateTx(book(1.01), 0n, m), CannotMigrate);
  assert.throws(() => planMigrateTx({ wc: 0n, wd: 0n, ac: 0n, ad: 0n }, 0n, m), CannotMigrate);
});
