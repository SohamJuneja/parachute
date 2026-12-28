// npm test: the migration planner (no network). Market: the demo pool's XLM
// (c 0.75) at $0.30 and PUSD (l 0.95) at $1, fresh rates (setup-testnet.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Networks, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { type Chain, RpcFailure, SimFailed } from "./chain.ts";
import { accountAuctionNotice, accountProblem, accountSaltOf, auctionStep, hasAuction, isNoAuctionTrap, MAX_ACCOUNT_SLOTS, moveOutcome, NO_WALLET_LOAN, borrowMargin, CannotMigrate, MAX_MIGRATE_STEPS, MIGRATE_FLOOR, type MigrateBook, type MigrateState, type MigrateTx, migrateDust, planFromState, planMigrateTx, planMigration, stepsFor } from "./migrate.ts";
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

const OUR_WASM = "ab".repeat(32);
const dep = { contracts: { pool: "C" + "P".repeat(55) }, wasm: { account: OUR_WASM } } as never;

test("only an account running Parachute's account code, in one of the wallet's first slots, takes the loan", () => {
  const own = protectAccountId(c, wallet, 0);
  assert.equal(accountProblem(dep, wallet, own, OUR_WASM, protectSalt(0), null), null);
  assert.match(accountProblem(dep, wallet, own, undefined, protectSalt(0), null)!, /is not deployed/);
  // a contract the wallet itself deployed at its slot address, running other code (a malicious contract)
  assert.match(accountProblem(dep, wallet, own, "ee".repeat(32), protectSalt(0), null)!, /does not run Parachute's account code \(it runs wasm eeeeeeee, not abababab\)/);
  assert.match(accountProblem(dep, wallet, own, null, protectSalt(0), null)!, /a built-in executable/);
  // our code, the wallet's own, but in a slot the move does not search
  const far = protectAccountId(c, wallet, MAX_ACCOUNT_SLOTS);
  assert.equal(accountSaltOf(c, wallet, far), null);
  assert.match(accountProblem(dep, wallet, far, OUR_WASM, null, wallet)!, /slot 32 or higher.*slots 0 to 31/);
  const stranger = Keypair.random().publicKey();
  assert.match(accountProblem(dep, wallet, protectAccountId(c, stranger, 0), OUR_WASM, null, stranger)!, /your wallet did not deploy it \(its owner is/);
});

/** A chain whose simulateTransaction answers with `sim` (or throws it). */
const simChain = (sim: unknown) =>
  ({
    passphrase: Networks.TESTNET,
    server: {
      simulateTransaction: async () => {
        if (sim instanceof Error) throw sim;
        return sim;
      },
    },
  }) as unknown as Chain;

test("only Blend's no-auction trap means no auction; anything else surfaces", async () => {
  const pool = protectAccountId(c, wallet, 1); // any valid contract id
  const trap = { id: "1", latestLedger: 1, events: [], _parsed: true, error: "HostError: Error(WasmVm, InvalidAction)" };
  assert.equal(await hasAuction(simChain(trap), pool, wallet), false);
  const found = { id: "1", latestLedger: 1, events: [], _parsed: true, transactionData: new SorobanDataBuilder(), minResourceFee: "0", result: { auth: [], retval: xdr.ScVal.scvVoid() } };
  assert.equal(await hasAuction(simChain(found), pool, wallet), true);
  const contractErr = { ...trap, error: "HostError: Error(Contract, #1200)" };
  await assert.rejects(hasAuction(simChain(contractErr), pool, wallet), SimFailed);
  await assert.rejects(hasAuction(simChain(new RpcFailure("simulateTransaction", "503", { status: 503, transient: true })), pool, wallet), RpcFailure);
  assert.equal(isNoAuctionTrap(new Error("Error(WasmVm, InvalidAction)")), false, "only a failed simulation");
  assert.equal(isNoAuctionTrap(new SimFailed("view get_auction", "HostError: Error(Storage, MissingValue)", [])), false);
});

test("an auction on the account after the wallet's loan is gone: cancelled while healthy, else the move is done with a notice", () => {
  const moved = (hf: number): MigrateBook => ({ wc: 0n, wd: 0n, ac: 10_000n * S7, ad: BigInt(Math.floor((2137.5 / hf) * 1e7)) });
  const healthy = { ...stateOf(moved(1.05), { wallet: false, account: true }), problems: [NO_WALLET_LOAN] };
  const txs = planFromState(healthy, 5);
  assert.deepEqual(txs.map((t) => [t.kind, t.auctionOf]), [["cancel-auction", "account"]]);
  assert.equal(accountAuctionNotice(healthy), null);
  const sick = { ...stateOf(moved(1.0), { wallet: false, account: true }), problems: [NO_WALLET_LOAN] };
  const notice = accountAuctionNotice(sick);
  assert.match(notice!, /Your wallet's loan has moved, but Blend has a liquidation auction open on your account's loan \(HF 1\.000\).*Turn on protection with a reserve now/);
  assert.throws(() => planFromState(sick, 5), (e: Error) => e instanceof CannotMigrate && e.message === notice);
  // another problem with the account still wins
  assert.throws(() => planFromState({ ...healthy, problems: [NO_WALLET_LOAN, "X does not run Parachute's account code"] }, 5), /does not run Parachute's account code/);
});

test("moveOutcome asks the network for the transaction first and reads positions only when it has no answer", async () => {
  const before = stateOf(book(1.05), { wallet: false, account: false });
  const t = planFromState(before, 1)[0]!;
  const unchanged = async () => before;
  const landedBook = async () => ({ ...before, book: { ...before.book, wc: before.book.wc - 1_000n * S7 } });
  const chainSays = (r: unknown) => ({ server: { getTransaction: async () => { if (r instanceof Error) throw r; return r; } } }) as unknown as Chain;
  const hash = "ab".repeat(32);
  // the transaction's own status beats the positions, both ways
  const ok = await moveOutcome(chainSays({ status: "SUCCESS", ledger: 42 }), hash, before, unchanged, t);
  assert.deepEqual([ok.landed, ok.from], [true, "transaction"]);
  assert.match(ok.text, /succeeded in ledger 42/);
  const failed = await moveOutcome(chainSays({ status: "FAILED" }), hash, before, landedBook, t);
  assert.deepEqual([failed.landed, failed.from], [false, "transaction"]);
  assert.match(failed.text, /reverted whole, nothing moved/);
  // no record, or the RPC down: the positions decide
  const none = await moveOutcome(chainSays({ status: "NOT_FOUND" }), hash, before, landedBook, t);
  assert.deepEqual([none.landed, none.from], [true, "positions"]);
  assert.match(none.text, /no record of transaction abababab yet/);
  const down = await moveOutcome(chainSays(new Error("socket hang up")), hash, before, unchanged, t);
  assert.deepEqual([down.landed, down.from], [false, "positions"]);
  await assert.rejects(moveOutcome(chainSays(new Error("down")), hash, before, async () => { throw new Error("down too"); }, t), /not known whether it landed/);
});
