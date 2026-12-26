// npm test: the migration planner (no network). Market: the demo pool's XLM
// (c 0.75) at $0.30 and PUSD (l 0.95) at $1, fresh rates (setup-testnet.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import type { Chain } from "./chain.ts";
import { accountSaltOf, auctionStep, borrowMargin, CannotMigrate, MAX_MIGRATE_STEPS, MIGRATE_FLOOR, type MigrateBook, type MigrateState, type MigrateTx, migrateDust, planFromState, planMigrateTx, planMigration, stepsFor } from "./migrate.ts";
import { hfFrom, type LoanMarket, protectAccountId, protectSalt } from "./protect.ts";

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

/** Every migrate call withdraws explicit amounts (never "all"), and only a final wallet-only collect takes the dust. */
function explicitThenCollect(txs: MigrateTx[]): void {
  const last = txs.at(-1)!;
  assert.equal(last.kind, "collect");
  assert.equal(last.end.wc + last.end.wd, 0n);
  for (const t of txs.slice(0, -1)) {
    assert.equal(t.kind, "migrate");
    assert.ok(t.last !== null && t.last > 0n, "an explicit last withdrawal");
  }
  const closing = txs.at(-2)!;
  assert.equal(closing.end.wd, 0n);
  assert.ok(closing.end.wc > 0n && closing.end.wc <= migrateDust(10_000n * S7), `dust ${closing.end.wc}`);
}

test("HF 1.2 moves in one transaction of 6 steps, then collects the dust", () => {
  const txs = planMigration(book(1.2), 0n, m);
  assert.deepEqual(txs.map((t) => [t.kind, t.steps.length]), [["migrate", 6], ["collect", 0]]);
  explicitThenCollect(txs);
  assert.equal(txs[0]!.end.wd, 0n);
  assert.equal(txs[0]!.end.ac + txs[0]!.end.wc, 10_000n * S7);
  assert.equal(txs[0]!.minHf, 0n, "the closing call checks the account against the floor");
  assert.ok(txs[0]!.accountHfAfter >= MIGRATE_FLOOR);
});

test("HF 1.05 splits into 4 transactions, both loans near 1.05 between them", () => {
  const b = book(1.05);
  const combined = hfFrom(b.wc, b.wd, m);
  const txs = planMigration(b, 0n, m);
  assert.deepEqual(txs.map((t) => t.steps.length), [8, 8, 8, 2, 0]);
  explicitThenCollect(txs);
  for (const t of txs.slice(0, -2)) {
    assert.ok(t.steps.length <= MAX_MIGRATE_STEPS);
    assert.ok(t.walletHfAfter >= MIGRATE_FLOOR && t.accountHfAfter >= MIGRATE_FLOOR);
    assert.ok(t.walletHfAfter >= t.minHf && t.accountHfAfter >= t.minHf, "the migrator's end check passes");
    for (const hf of [t.walletHfAfter, t.accountHfAfter]) assert.ok(hf > combined - 50_000n && hf < combined + 50_000n, `${hf} near ${combined}`);
  }
  const end = txs.at(-1)!.end;
  assert.equal(end.wc + end.wd, 0n);
  assert.equal(end.ac, b.wc - txs.at(-2)!.end.wc, "the account holds all but the collected dust");
  assert.ok(end.ad >= b.wd && end.ad - b.wd < S7, "the account owes the debt plus the borrow margins");
});

test("a wallet holding the debt moves in one pass", () => {
  const b = book(1.05);
  const txs = planMigration(b, b.wd * 2n, m);
  assert.deepEqual(txs.map((t) => [t.kind, t.steps.length]), [["migrate", 0], ["collect", 0]]);
  explicitThenCollect(txs);
  assert.ok(txs[0]!.ownRepay > b.wd);
  // holding a little less than the debt plus margin is the step plan
  assert.equal(planMigration(b, b.wd, m).length, 5);
});

test("collateral with no debt moves explicitly; a dust-only wallet just collects", () => {
  const txs = planMigration({ wc: 500n * S7, wd: 0n, ac: 0n, ad: 0n }, 0n, m);
  assert.deepEqual(txs.map((t) => t.kind), ["migrate", "collect"]);
  assert.equal(txs[0]!.last, 500n * S7 - migrateDust(500n * S7));
  assert.deepEqual(planMigration({ wc: 345n, wd: 0n, ac: 9n, ad: 9n }, 0n, m).map((t) => t.kind), ["collect"]);
});

test("a wallet at or under the floor is refused", () => {
  assert.throws(() => planMigrateTx(book(1.01), 0n, m), CannotMigrate);
  assert.throws(() => planMigrateTx({ wc: 0n, wd: 0n, ac: 0n, ad: 0n }, 0n, m), CannotMigrate);
});

test("the one-pass branch applies the step path's floor check", () => {
  const b = book(1.005); // the wallet under the floor
  assert.throws(() => planMigrateTx(b, b.wd + borrowMargin(b.wd), m), (e: Error) => e instanceof CannotMigrate && /at or under the floor 1\.010/.test(e.message));
  // a healthy wallet loan into an account already under the floor: the one-pass result would end under it
  const acct: MigrateBook = { wc: 100n * S7, wd: 10n * S7, ac: 10_000n * S7, ad: 2_130n * S7 };
  assert.ok(hfFrom(acct.wc, acct.wd, m) > MIGRATE_FLOOR);
  assert.throws(() => planMigrateTx(acct, acct.wd + borrowMargin(acct.wd), m), (e: Error) => e instanceof CannotMigrate && /account would end at HF/.test(e.message));
});

const c = { passphrase: Networks.TESTNET } as unknown as Chain;
const wallet = "GBLRSJ33EIX2LRBNOOEINGD5XAZKXLXSELNEZLQ7UXIGRWZ7JBDS4VAR";
const stateOf = (b: MigrateBook, auctions: MigrateState["auctions"]): MigrateState => ({
  wallet,
  account: protectAccountId(c, wallet, 0),
  market: m,
  book: b,
  walletDebtHeld: 0n,
  problems: [],
  walletHf: hfFrom(b.wc, b.wd, m),
  accountHf: b.ad === 0n ? 10n ** 30n : hfFrom(b.ac, b.ad, m),
  salt: protectSalt(0),
  auctions,
});

test("an open auction is cancelled first while the loan is healthy, refused otherwise", () => {
  const healthy = stateOf(book(1.05), { wallet: true, account: false });
  const txs = planFromState(healthy, 1);
  assert.equal(txs[0]!.kind, "cancel-auction");
  assert.equal(txs[0]!.auctionOf, "wallet");
  assert.deepEqual(txs.slice(1).map((t) => t.steps.length), [8, 8, 8, 2, 0], "then the usual move");
  assert.equal(auctionStep(stateOf(book(1.05), { wallet: false, account: false })), null);
  const sick = stateOf(book(1.005), { wallet: true, account: false });
  assert.throws(() => planFromState(sick, 1), (e: Error) => e instanceof CannotMigrate && /liquidation auction open on your wallet's loan/.test(e.message));
});

test("only the wallet's own Parachute account has a salt", () => {
  assert.deepEqual(accountSaltOf(c, wallet, protectAccountId(c, wallet, 3)), protectSalt(3));
  assert.equal(accountSaltOf(c, wallet, protectAccountId(c, Keypair.random().publicKey(), 0)), null);
});
