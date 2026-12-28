// "Move my existing loan": plan and build the migrator transactions that move a
// plain wallet's Blend loan into its Parachute account. Browser-safe.
//
// contracts/migrator runs a loop on one pool, per step: the account supplies
// what the wallet withdrew and borrows the debt asset, then the wallet repays
// with it and withdraws the next slice. Every Blend submit must end at HF >=
// 1.0000100 (Blend v2.0.0 pool/src/pool/submit.rs:186-195); this planner keeps
// both loans at FLOOR (1.01) or above after every step instead.
//
// Plan math. With combined HF H and floor f, each step moves about (H - f) / f
// of the debt, so a full move takes about f / (H - f) steps: 6 at HF 1.2, 12 at
// 1.1, 26 at 1.05. One transaction carries at most MAX_STEPS (8), because each
// step emits about 1,680 bytes of contract events against the network's 16,384
// byte cap (CONFIG_SETTING_CONTRACT_EVENTS_V0; contracts/migrator/src/lib.rs).
// A longer move is split into chunks: the last withdrawal of a chunk leaves the
// wallet at the combined HF, so between transactions both loans sit at about
// the HF the loan had, and the migrator refuses a chunk that leaves either one
// under max(min_hf, 1.01) by the guard's health view.
//
// A wallet that already holds the debt plus a small margin moves in one pass:
// it repays from its own balance, the account takes all the collateral and
// borrows the same amount back to the wallet.
//
// Every transaction is planned from fresh chain state (nextMigrateTx), so a
// price move or a rescue between transactions is taken into account.
//
// No amount the account authorizes may depend on the ledger the transaction
// lands in. The account's auth entry is recorded in simulation with exact
// arguments, and its last call is SupplyCollateral of what the wallet just
// withdrew. A "withdraw everything" (last_withdraw None, Blend caps i64::MAX at
// the position, actions.rs:371-376) withdraws the position at the landing
// ledger, which grows with the collateral's b_rate wherever it is borrowed, so
// the transfer no longer matches its authorization and the host refuses it
// (seen on Blend TestnetV2, 2026-12-26). So the closing transaction withdraws
// an explicit amount, a few stroops under the position (DUST), and one
// wallet-only transaction, submit(wallet, wallet, wallet, [withdraw all]), then
// collects that dust to the wallet. Its only authorization is the wallet's own,
// with fixed arguments.

import { Operation, type xdr } from "@stellar/stellar-sdk";
import { mulCeil, mulFloor, SCALAR_12, SCALAR_7 } from "./auction.ts";
import { blendEmissionKeys, type Chain, fmt7, type InvokeOpts, prepareOp, type ReadWriteRule, REQ, request, SimFailed, sv, view } from "./chain.ts";
import { contractCodes, hostMessages } from "./errors.ts";
import { instanceWasm } from "./ttl.ts";
import type { Deployment } from "./deployment.ts";
import { HF_NO_DEBT } from "./market.ts";
import { fmtAmount, fmtHf, hfFrom, type LoanMarket, type Plan, planOpts, POOL_SUBMIT_CPU_MARGIN_PCT, protectAccountId, protectSalt, readMarketView, short } from "./protect.ts";

/** contracts/migrator FLOOR: the lowest HF a step or a chunk may leave either loan at. */
export const MIGRATE_FLOOR = 10_100_000n;
/** contracts/migrator MAX_STEPS. */
export const MAX_MIGRATE_STEPS = 8;
/** A chunk's min_hf is the combined HF less this (0.5%), to absorb rounding and interest. */
export const MIGRATE_END_SLACK_BPS = 50n;
/**
 * Fee of a later transaction, from the step count: a fit to the declared fees
 * (with prepareOp's 20% margin) of the 8-step and 2-step chunks on testnet
 * 2026-12-26 (159,826 and 70,477 stroops). The first transaction also pays rent
 * for the account's new pool entries, so it is simulated instead.
 */
export const LATER_TX_FEE = { base: 40_700n, perStep: 14_900n } as const;
/** Instruction margin for migrate and collect transactions (prepareOp cpuMarginPct). */
export const MIGRATE_CPU_MARGIN_PCT = 25;
/** Declared fee of the dust collect (one pool.submit, no migrator), rounded up. */
export const COLLECT_FEE = 40_000n;
/** Declared fee of an auction cancel (one pool.submit), rounded up. */
export const CANCEL_AUCTION_FEE = 60_000n;
/** Slots searched for the salt the wallet deployed its account with (protectSalt). */
export const MAX_ACCOUNT_SLOTS = 32;
/**
 * The pool's emission entries, declared read-write in every migrate
 * transaction (chain.ts withReadWrite): Blend v2.0.0 PoolDataKey EmisData(u32)
 * and UserEmis(UserReserveKey) (pool/src/storage.rs:134-138).
 */
export const poolEmissionKeys = (st: Deployment): ReadWriteRule[] => blendEmissionKeys(st.contracts.pool!);

export type MigrateStep = { withdraw: bigint; borrow: bigint };
/** Underlying amounts: wallet collateral / debt, account collateral / debt. */
export type MigrateBook = { wc: bigint; wd: bigint; ac: bigint; ad: bigint };
export type MigrateTx = {
  /**
   * "collect": the wallet withdraws the dust a closing transaction left, to itself (no migrator call).
   * "cancel-auction": deletes Blend's liquidation auction on `auctionOf` first, which Blend allows only
   * while that loan is healthy (actions.rs:267-270); a submit from a user with an auction open fails
   * AuctionInProgress 1212 (submit.rs:170-177).
   */
  kind: "migrate" | "collect" | "cancel-auction";
  auctionOf?: "wallet" | "account";
  steps: MigrateStep[];
  /** the last withdrawal; null only for a collect */
  last: bigint | null;
  ownRepay: bigint;
  minHf: bigint;
  /** projected book after the transaction, at the market it was planned with */
  end: MigrateBook;
  /** projected HFs after the transaction */
  walletHfAfter: bigint;
  accountHfAfter: bigint;
};

function maxDebt(coll: bigint, hf: bigint, m: LoanMarket): bigint {
  const collBase = mulFloor(mulFloor(coll, m.xlmPrice, SCALAR_7), m.cXlm, SCALAR_7);
  const liab = mulFloor(mulFloor(collBase, SCALAR_7, hf), m.lPusd, SCALAR_7);
  return mulFloor(liab, SCALAR_7, m.pusdPrice);
}
function minColl(debt: bigint, hf: bigint, m: LoanMarket): bigint {
  const liabBase = mulCeil(mulCeil(debt, m.pusdPrice, SCALAR_7), SCALAR_7, m.lPusd);
  const collBase = mulCeil(liabBase, hf, SCALAR_7);
  return mulCeil(mulCeil(collBase, SCALAR_7, m.cXlm), SCALAR_7, m.xlmPrice);
}
/** 0.1% under an exact bound, for Blend's b- and d-token rounding. */
const shave = (v: bigint): bigint => v - v / 1000n - 1n;
/** Interest margin on the last borrow; Blend refunds the excess to the account. */
export const borrowMargin = (debt: bigint): bigint => debt / 10_000n + 100n;
/** What a closing transaction leaves in the wallet: under the position at any later ledger (b_rate only grows), above b-token rounding. */
export const migrateDust = (coll: bigint): bigint => coll / 1_000_000n + 100n;
/** Wallet collateral with no debt at or under this is collected to the wallet instead of moved (1 XLM). */
export const COLLECT_MAX = 10_000_000n;

export class CannotMigrate extends Error {}

/** readMigrateState's problem for a wallet with nothing on the pool. */
export const NO_WALLET_LOAN = "the wallet has no loan on this pool";

const underFloor = (hf: bigint, floor: bigint): string => `the wallet's HF ${fmtHf(hf)} is at or under the floor ${fmtHf(floor)}: repay some debt or add collateral first`;

/**
 * One transaction from `book`. `ownRepay` > 0 only when the wallet holds at
 * least the debt plus borrowMargin: then the move is one pass with no steps.
 */
export function planMigrateTx(book: MigrateBook, ownRepay: bigint, m: LoanMarket, floor = MIGRATE_FLOOR, maxSteps = MAX_MIGRATE_STEPS): MigrateTx {
  let { wc, wd, ac, ad } = book;
  if (wd <= 0n && wc <= 0n) throw new CannotMigrate("the wallet has no loan on this pool");
  const combined = hfFrom(wc + ac, wd + ad, m);
  const done = (steps: MigrateStep[], last: bigint | null, minHf: bigint, kind: MigrateTx["kind"] = "migrate"): MigrateTx => ({
    kind,
    steps,
    last,
    ownRepay,
    minHf,
    end: { wc, wd, ac, ad },
    walletHfAfter: hfFrom(wc, wd, m),
    accountHfAfter: hfFrom(ac, ad, m),
  });
  if (wd > 0n && hfFrom(wc, wd, m) <= floor) throw new CannotMigrate(underFloor(hfFrom(wc, wd, m), floor));
  if (ownRepay > 0n) {
    if (ownRepay < wd + borrowMargin(wd) - 100n) throw new CannotMigrate("own repay below the debt: use the step plan");
    const after = hfFrom(ac + wc - migrateDust(wc), ad + ownRepay, m);
    if (after < floor) throw new CannotMigrate(`moved in one pass, your account would end at HF ${fmtHf(after)}, under the floor ${fmtHf(floor)}: repay some debt or add collateral first`);
    const last = wc - migrateDust(wc);
    ac += last;
    ad += ownRepay; // the account borrows ownRepay back to the wallet; the repay above the debt came back to it
    wc -= last;
    wd = 0n;
    return done([], last, 0n);
  }
  if (wd === 0n) {
    if (wc <= COLLECT_MAX) {
      wc = 0n;
      return done([], null, 0n, "collect");
    }
    const last = wc - migrateDust(wc);
    ac += last;
    wc -= last;
    return done([], last, 0n);
  }
  const steps: MigrateStep[] = [];
  let x = shave(wc - minColl(wd, floor, m));
  if (x <= 0n) throw new CannotMigrate("no room above the floor to start");
  for (let i = 0; i < maxSteps; i++) {
    wc -= x;
    ac += x;
    let y = shave(maxDebt(ac, floor, m) - ad);
    if (y <= 0n) throw new CannotMigrate(`step ${i + 1}: the account cannot borrow at the floor`);
    if (y >= wd) {
      y = wd + borrowMargin(wd);
      steps.push({ withdraw: x, borrow: y });
      ad += y;
      wd = 0n;
      const last = wc - migrateDust(wc);
      ac += last;
      wc -= last;
      return done(steps, last, 0n);
    }
    steps.push({ withdraw: x, borrow: y });
    ad += y;
    wd -= y;
    x = i === maxSteps - 1 ? shave(wc - minColl(wd, combined, m)) : shave(wc - minColl(wd, floor, m));
  }
  wc -= x;
  ac += x;
  return done(steps, x, (combined * (10_000n - MIGRATE_END_SLACK_BPS)) / 10_000n);
}

/** Every transaction of a move, projected at one market (prices and rates held still). */
export function planMigration(book: MigrateBook, walletDebtHeld: bigint, m: LoanMarket): MigrateTx[] {
  const out: MigrateTx[] = [];
  let b = book;
  const own = walletDebtHeld >= book.wd + borrowMargin(book.wd) ? book.wd + borrowMargin(book.wd) : 0n;
  for (let n = 0; n < 20; n++) {
    const t = planMigrateTx(b, n === 0 ? own : 0n, m);
    out.push(t);
    if (t.end.wc === 0n && t.end.wd === 0n) return out;
    b = t.end;
  }
  throw new CannotMigrate("more than 20 transactions");
}

/** About f / (H - f): the steps a full move takes at combined HF `hf`. */
export function stepsFor(hf: bigint, floor = MIGRATE_FLOOR): number {
  if (hf <= floor) return Infinity;
  return Math.ceil(Number(floor) / Number(hf - floor));
}

// ---------- chain state ----------

type Reserve = { config: { index: number }; data: { b_rate: bigint; d_rate: bigint } };
type PoolPositions = { liabilities: Map<unknown, bigint> | Record<string, bigint>; collateral: Map<unknown, bigint> | Record<string, bigint>; supply: unknown };

const entries = (o: PoolPositions["collateral"]): [number, bigint][] =>
  o instanceof Map ? [...o].map(([k, v]) => [Number(k), BigInt(v)]) : Object.entries(o ?? {}).map(([k, v]) => [Number(k), BigInt(v)]);

export type MigrateState = {
  wallet: string;
  account: string;
  market: LoanMarket;
  book: MigrateBook;
  /** the wallet's balance of the debt asset (0 without a trustline) */
  walletDebtHeld: bigint;
  /** why this wallet's position cannot be moved as is (other reserves), empty when it can */
  problems: string[];
  walletHf: bigint;
  accountHf: bigint;
  /** the salt the wallet deployed `account` with (protectSalt of its slot); null when it is not the wallet's account */
  salt: Uint8Array | null;
  /** Blend user liquidation auctions open now */
  auctions: { wallet: boolean; account: boolean };
};

/**
 * Blend's get_auction(0, user) unwraps a temporary entry that is missing when
 * there is no auction (pool/src/contract.rs:580-582, storage.rs:607-616), so
 * the simulation traps: host message "VM call trapped:
 * UnreachableCodeReached", Error(WasmVm, InvalidAction), no contract error
 * (read on both pools, 2026-12-27). Only that failure means "no auction".
 */
export function isNoAuctionTrap(e: unknown): boolean {
  if (!(e instanceof SimFailed) || contractCodes(e).length) return false;
  return hostMessages(e.events).some((m) => /UnreachableCodeReached/.test(m)) || /Error\(WasmVm, InvalidAction\)/.test(e.text);
}

/** Is a user liquidation auction open on `user`? An RPC failure or any other error is thrown, not read as "no". */
export const hasAuction = (c: Chain, pool: string, user: string): Promise<boolean> =>
  view(c, pool, "get_auction", [sv.u32(0), sv.addr(user)]).then(
    () => true,
    (e) => {
      if (isNoAuctionTrap(e)) return false;
      throw e;
    },
  );

/** The salt of the wallet's account at `account`, or null when none of the wallet's first MAX_ACCOUNT_SLOTS slots gives that address. */
export function accountSaltOf(c: Chain, wallet: string, account: string): Uint8Array | null {
  for (let i = 0; i < MAX_ACCOUNT_SLOTS; i++) if (protectAccountId(c, wallet, i) === account) return protectSalt(i);
  return null;
}

/**
 * Why `account` cannot take the wallet's loan, or null when it can. `exe` is
 * the Wasm hash its instance runs (null: a built-in executable such as a SAC;
 * undefined: no instance), `salt` the wallet's slot salt that derives it (null
 * when none of the first MAX_ACCOUNT_SLOTS does) and `owner` its owner(), read
 * only for that last case.
 */
export function accountProblem(st: Deployment, wallet: string, account: string, exe: string | null | undefined, salt: Uint8Array | null, owner: string | null): string | null {
  if (exe === undefined) return `${short(account)} is not deployed: deploy your Parachute account first`;
  if (exe !== st.wasm.account) {
    return `${short(account)} does not run Parachute's account code (it runs ${exe ? `wasm ${exe.slice(0, 8)}` : "a built-in executable"}, not ${st.wasm.account!.slice(0, 8)}), so nothing moves into it`;
  }
  if (salt) return null;
  return owner === wallet
    ? `${short(account)} is a Parachute account of your wallet's, but not in its first ${MAX_ACCOUNT_SLOTS} slots (slot ${MAX_ACCOUNT_SLOTS} or higher), which is where the move looks for it: move the loan into an account in slots 0 to ${MAX_ACCOUNT_SLOTS - 1}`
    : `${short(account)} is a Parachute account, but your wallet did not deploy it${owner ? ` (its owner is ${short(owner)})` : ""}: the migrator moves a loan only into an account your wallet deployed itself`;
}

/** The wallet's and the account's positions on the pool, in underlying units (Blend's rounding). */
export async function readMigrateState(c: Chain, st: Deployment, wallet: string, account: string): Promise<MigrateState> {
  const pool = st.contracts.pool!;
  const coll = st.assets.xlm!.sac;
  const debt = st.assets.pusd!.sac;
  const [market, rx, rp, pw, pa, held, aw, aa, exes] = await Promise.all([
    readMarketView(c, st),
    view<Reserve>(c, pool, "get_reserve", [sv.addr(coll)]),
    view<Reserve>(c, pool, "get_reserve", [sv.addr(debt)]),
    view<PoolPositions>(c, pool, "get_positions", [sv.addr(wallet)]),
    view<PoolPositions>(c, pool, "get_positions", [sv.addr(account)]),
    view<bigint>(c, debt, "balance", [sv.addr(wallet)]).catch(() => 0n),
    hasAuction(c, pool, wallet),
    hasAuction(c, pool, account),
    instanceWasm(c, [account]),
  ]);
  const xi = rx.config.index;
  const pi = rp.config.index;
  const under = (p: PoolPositions) => {
    const b = entries(p.collateral).find(([k]) => k === xi)?.[1] ?? 0n;
    const d = entries(p.liabilities).find(([k]) => k === pi)?.[1] ?? 0n;
    return { c: (b * BigInt(rx.data.b_rate)) / SCALAR_12, d: (d * BigInt(rp.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12 };
  };
  const w = under(pw);
  const a = under(pa);
  const problems: string[] = [];
  const otherColl = entries(pw.collateral).filter(([k, v]) => k !== xi && v > 0n);
  const otherDebt = entries(pw.liabilities).filter(([k, v]) => k !== pi && v > 0n);
  if (otherColl.length) problems.push(`the wallet has collateral in ${otherColl.length} other reserve(s): only ${st.assets.xlm!.code} collateral moves`);
  if (otherDebt.length) problems.push(`the wallet owes ${otherDebt.length} other reserve(s): only ${st.assets.pusd!.code} debt moves`);
  if (w.c === 0n && w.d === 0n) problems.push(NO_WALLET_LOAN);
  // The account must run Parachute's account code: the migrator checks only
  // that the wallet deployed it (with_address(wallet, salt)), and a wallet can
  // deploy any contract there, a malicious one included.
  const exe = exes.get(account);
  const slotSalt = accountSaltOf(c, wallet, account);
  const owner = exe === st.wasm.account && !slotSalt ? await view<string>(c, account, "owner", []).catch(() => null) : null;
  const bad = accountProblem(st, wallet, account, exe, slotSalt, owner);
  if (bad) problems.push(bad);
  const salt = bad ? null : slotSalt;
  return {
    wallet,
    account,
    market,
    book: { wc: w.c, wd: w.d, ac: a.c, ad: a.d },
    walletDebtHeld: BigInt(held),
    problems,
    walletHf: w.d === 0n ? HF_NO_DEBT : hfFrom(w.c, w.d, market),
    accountHf: a.d === 0n ? HF_NO_DEBT : hfFrom(a.c, a.d, market),
    salt,
    auctions: { wallet: aw, account: aa },
  };
}

/**
 * An auction cancel to send before anything else, or a refusal. Blend deletes
 * a user liquidation auction only in a submit that leaves that user healthy
 * (actions.rs:267-270), and the move needs both loans above the floor anyway,
 * so a cancel is planned only above MIGRATE_FLOOR.
 */
export function auctionStep(s: MigrateState): MigrateTx | null {
  const who = s.auctions.wallet ? "wallet" : s.auctions.account ? "account" : null;
  if (!who) return null;
  const hf = who === "wallet" ? s.walletHf : s.accountHf;
  const whose = who === "wallet" ? "your wallet's loan" : "your account's loan";
  if (hf <= MIGRATE_FLOOR) {
    throw new CannotMigrate(
      `Blend has a liquidation auction open on ${whose} (HF ${fmtHf(hf)}). It can be cancelled only while that loan is healthy, and the move needs it above ${fmtHf(MIGRATE_FLOOR)}: repay some debt or add collateral first. Until then a liquidator may fill the auction.`,
    );
  }
  return { kind: "cancel-auction", auctionOf: who, steps: [], last: null, ownRepay: 0n, minHf: 0n, end: s.book, walletHfAfter: s.walletHf, accountHfAfter: s.accountHf };
}

/** True when the wallet's loan is gone (moved, or never there). */
export const walletLoanGone = (s: MigrateState): boolean => s.book.wc === 0n && s.book.wd === 0n;

/**
 * After the move, while the wallet's loan is gone: an open auction on the
 * account's loan that cannot be cancelled now (HF at or under the floor). The
 * move is done, so this does not stop it; it says what to do instead.
 */
export function accountAuctionNotice(s: MigrateState): string | null {
  if (!walletLoanGone(s) || !s.auctions.account || s.accountHf > MIGRATE_FLOOR) return null;
  return (
    `Your wallet's loan has moved, but Blend has a liquidation auction open on your account's loan (HF ${fmtHf(s.accountHf)}). ` +
    `Blend cancels it only in a transaction that leaves the loan healthy. Turn on protection with a reserve now: a keeper's rescue repays from the reserve and deletes the auction in the same transaction. ` +
    "Or repay some debt yourself. Until then a liquidator may fill the auction."
  );
}

/** Every transaction still to send for `s`: auction cancels first, then the move. */
export function planFromState(s: MigrateState, n: number): MigrateTx[] {
  if (walletLoanGone(s) && s.auctions.account) {
    // the move is done; only the account's auction is left (cancelled here while it can be, else accountAuctionNotice)
    const rest = s.problems.filter((p) => p !== NO_WALLET_LOAN);
    if (rest.length) throw new CannotMigrate(rest.join("; "));
    const notice = accountAuctionNotice(s);
    if (notice) throw new CannotMigrate(notice);
    return [{ kind: "cancel-auction", auctionOf: "account", steps: [], last: null, ownRepay: 0n, minHf: 0n, end: s.book, walletHfAfter: s.walletHf, accountHfAfter: s.accountHf }];
  }
  if (s.problems.length) throw new CannotMigrate(s.problems.join("; "));
  const cancel = auctionStep(s);
  if (cancel) {
    // the other side's auction, if any, is cancelled next (it is re-read before that transaction)
    const other = cancel.auctionOf === "wallet" && s.auctions.account ? [{ ...cancel, auctionOf: "account" as const }] : [];
    return [cancel, ...other, ...planMigration(s.book, n === 1 ? s.walletDebtHeld : 0n, s.market)];
  }
  return planMigration(s.book, n === 1 ? s.walletDebtHeld : 0n, s.market);
}

// ---------- transactions ----------

/** The migrator.migrate call for one planned transaction. */
export function migrateOp(st: Deployment, wallet: string, account: string, salt: Uint8Array, t: MigrateTx): xdr.Operation {
  if (t.kind === "cancel-auction") {
    const user = t.auctionOf === "account" ? account : wallet;
    const del = request(REQ.DELETE_LIQUIDATION, user, 0n); // Blend ignores the address and amount of this request (actions.rs:268)
    return Operation.invokeContractFunction({ contract: st.contracts.pool!, function: "submit", args: [sv.addr(user), sv.addr(user), sv.addr(user), sv.vec([del])] });
  }
  if (t.kind === "collect") {
    // i64::MAX: Blend caps a withdrawal at the position (actions.rs:371-376). Only the wallet authorizes this one.
    const all = request(REQ.WITHDRAW_COLLATERAL, st.assets.xlm!.sac, 9_223_372_036_854_775_807n);
    return Operation.invokeContractFunction({ contract: st.contracts.pool!, function: "submit", args: [sv.addr(wallet), sv.addr(wallet), sv.addr(wallet), sv.vec([all])] });
  }
  const steps = t.steps.map((s) => sv.struct({ withdraw: sv.i128(s.withdraw), borrow: sv.i128(s.borrow) }));
  return Operation.invokeContractFunction({
    contract: st.contracts.migrator!,
    function: "migrate",
    args: [sv.addr(wallet), sv.addr(account), sv.bytes(salt), sv.addr(st.assets.xlm!.sac), sv.i128(t.ownRepay), sv.vec(steps), t.last === null ? sv.void() : sv.i128(t.last), sv.i128(t.minHf)],
  });
}

/** Between the transactions of a move, neither half is protected (shown on every multi-transaction plan). */
export const BETWEEN_TRANSACTIONS =
  "Between transactions neither half is protected: the part still in your wallet is a plain Blend loan, and the part in your account is not registered with the guard until you turn protection on after the move. Sign them one after another.";

export function migratePlan(st: Deployment, wallet: string, account: string, salt: Uint8Array, t: MigrateTx, n: number, total: number): Plan {
  const op = migrateOp(st, wallet, account, salt, t);
  const rw = poolEmissionKeys(st);
  const coll = st.assets.xlm!.code === "native" ? "XLM" : st.assets.xlm!.code;
  const debt = st.assets.pusd!.code;
  const moved = t.steps.reduce((s, x) => s + x.withdraw, 0n) + (t.last ?? 0n);
  const closing = t.end.wd === 0n;
  if (t.kind === "cancel-auction") {
    const own = t.auctionOf === "wallet";
    return {
      id: `migrate-${n}`,
      title: `Move your loan: transaction ${n} of ${total}, cancel Blend's liquidation auction`,
      summary: [
        `Blend has a liquidation auction open on ${own ? "your wallet's" : "your account's"} loan. Blend refuses any other change to that loan while it is open, so this cancels it first. Blend allows that only because the loan is healthy again (HF ${fmtHf(own ? t.walletHfAfter : t.accountHfAfter)}).`,
        own ? "Only your wallet is involved: no Parachute contract is called." : "Your account approves it through your wallet's signature.",
      ],
      build: { kind: "soroban", op, cpuMarginPct: MIGRATE_CPU_MARGIN_PCT, readWrite: rw, ...(own ? {} : { owners: { [account]: wallet } }) },
    };
  }
  if (t.kind === "collect") {
    return {
      id: `migrate-${n}`,
      title: total === 1 ? "Collect the last of your wallet's collateral" : `Move your loan: transaction ${n} of ${total}, collect the dust`,
      summary: [
        `Your wallet owes nothing on the pool now. It still holds a few stroops of ${coll} collateral there, left so the move never depended on the ledger it landed in. This withdraws them to your wallet.`,
        "Only your wallet is involved: no Parachute contract is called.",
      ],
      build: { kind: "soroban", op, cpuMarginPct: MIGRATE_CPU_MARGIN_PCT, readWrite: rw },
    };
  }
  const summary =
    t.ownRepay > 0n
      ? [
          `Repays your ${fmtAmount(t.ownRepay)} ${debt} debt from your wallet, moves all your ${coll} collateral into your Parachute account, and borrows the same ${fmtAmount(t.ownRepay)} ${debt} back to your wallet from the account. One transaction.`,
          `Your account then holds the loan at HF ${fmtHf(t.accountHfAfter)}; your wallet keeps its ${debt}.`,
        ]
      : [
          `Transaction ${n} of ${total}: ${t.steps.length} step${t.steps.length === 1 ? "" : "s"}. In each, your account supplies the ${coll} your wallet just withdrew and borrows ${debt}, and your wallet repays with it.`,
          closing
            ? `This one finishes the move: your wallet's debt goes to zero and its collateral moves, all but ${fmtAmount(t.end.wc, 7)} ${coll} that the next transaction collects to your wallet. Your account ends at HF ${fmtHf(t.accountHfAfter)}.`
            : `It moves about ${fmtAmount(moved)} ${coll} and leaves both loans near HF ${fmtHf(t.accountHfAfter)} (wallet ${fmtHf(t.walletHfAfter)}). The migrator refuses it if either would end under ${fmtHf(t.minHf > MIGRATE_FLOOR ? t.minHf : MIGRATE_FLOOR)}.`,
          `Inside the transaction each step is planned to leave both loans at about HF ${fmtHf(MIGRATE_FLOOR)}. Blend refuses any step that would leave either under 1.00001, the migrator checks both against ${fmtHf(MIGRATE_FLOOR)} when the transaction ends, and if anything fails, nothing happens at all.`,
          ...(total > 1 ? [BETWEEN_TRANSACTIONS] : []),
        ];
  return {
    id: `migrate-${n}`,
    title: total === 1 ? "Move your loan into your account" : `Move your loan: transaction ${n} of ${total}`,
    summary: [...summary, `The migrator (${short(st.contracts.migrator!)}) never holds your funds: tokens go only between the pool, your wallet and your account, and it checks that before it finishes.`],
    build: { kind: "soroban", op, owners: { [account]: wallet }, cpuMarginPct: MIGRATE_CPU_MARGIN_PCT, readWrite: rw },
  };
}

export type MigrateEstimate = {
  txs: MigrateTx[];
  /** declared fee of the first transaction, simulated now (stroops) */
  firstFee: bigint;
  /** the rest, from LATER_TX_FEE and their step counts (stroops) */
  laterFees: bigint[];
  totalFee: bigint;
  text: string;
};

/** What the whole move will take, shown before the first signature. Simulates the first transaction. */
export async function estimateMigration(c: Chain, st: Deployment, s: MigrateState): Promise<MigrateEstimate> {
  const txs = planFromState(s, 1);
  const p = migratePlan(st, s.wallet, s.account, s.salt!, txs[0]!, 1, txs.length);
  if (p.build.kind !== "soroban") throw new Error("migrate plans are soroban calls");
  const first = await prepareOp(c, s.wallet, p.build.op, "migrate (estimate)", planOpts(p.build));
  const firstFee = BigInt(first.fee);
  const laterFees = txs
    .slice(1)
    .map((t) => (t.kind === "collect" ? COLLECT_FEE : t.kind === "cancel-auction" ? CANCEL_AUCTION_FEE : LATER_TX_FEE.base + LATER_TX_FEE.perStep * BigInt(t.steps.length)));
  const totalFee = laterFees.reduce((a, b) => a + b, firstFee);
  const steps = txs.reduce((n, t) => n + t.steps.length, 0);
  const collects = txs.filter((t) => t.kind === "collect").length;
  const cancels = txs.filter((t) => t.kind === "cancel-auction").length;
  const text =
    `${txs.length} transaction${txs.length === 1 ? "" : "s"}${cancels ? ` (the first cancels Blend's liquidation auction)` : ""}${collects ? `${cancels ? "," : ""} (the last collects a few stroops of dust to your wallet)` : ""}, ${steps} step${steps === 1 ? "" : "s"}, one approval each. ` +
    `Network fees about ${fmt7(totalFee)} XLM in all: ${fmt7(firstFee)} for the first (simulated now, it also pays rent for your account's new pool entries)` +
    (laterFees.length ? `, about ${fmt7(laterFees[0]!)} for each later one (estimated from its steps; each is simulated again before you sign it)` : "") +
    ". You pay what each transaction uses, at most the fee it shows when you sign.";
  return { txs, firstFee, laterFees, totalFee, text };
}

/** What a move transaction did, and how that is known. */
export type MoveOutcome = {
  /** true: it landed; false: it did not (failed on chain, or not landed as far as the chain shows) */
  landed: boolean;
  /** "transaction": getTransaction on its hash answered; "positions": it did not, so the pool positions decided */
  from: "transaction" | "positions";
  text: string;
  /** chain state read afterwards, when it could be read */
  after: MigrateState | null;
};

/**
 * What a move transaction whose result is unknown to the sender (not confirmed
 * in time, an RPC error while sending or polling) did. The transaction's own
 * hash is asked first (getTransaction): SUCCESS or FAILED settles it. Only
 * when the RPC has no record of it (NOT_FOUND) or cannot be reached are the
 * pool positions compared with the state it was planned on (positionsOutcome).
 */
export async function moveOutcome(c: Chain, hash: string, before: MigrateState, readAfter: () => Promise<MigrateState>, t: MigrateTx): Promise<MoveOutcome> {
  let status: string | null = null;
  let ledger: number | undefined;
  try {
    const r = await c.server.getTransaction(hash);
    status = r.status;
    ledger = "ledger" in r ? (r as { ledger?: number }).ledger : undefined;
  } catch {
    status = null;
  }
  const after = await readAfter().catch(() => null);
  const now = after ? ` ${positionsLine(after)}` : "";
  if (status === "SUCCESS") return { landed: true, from: "transaction", after, text: `The network shows transaction ${hash.slice(0, 8)} succeeded${ledger ? ` in ledger ${ledger}` : ""}.${now}` };
  if (status === "FAILED") return { landed: false, from: "transaction", after, text: `The network shows transaction ${hash.slice(0, 8)} failed: it reverted whole, nothing moved.${now} Review it again to plan it from fresh chain state.` };
  if (!after) {
    throw new Error(`neither transaction ${hash.slice(0, 8)} nor the pool could be read just now, so it is not known whether it landed: check the explorer for your wallet before reviewing again`);
  }
  const o = positionsOutcome(before, after, t);
  const why = status === "NOT_FOUND" ? `The network has no record of transaction ${hash.slice(0, 8)} yet` : `Transaction ${hash.slice(0, 8)} could not be looked up`;
  return { ...o, from: "positions", after, text: `${why}, so the pool positions decide. ${o.text}` };
}

const positionsLine = (a: MigrateState): string =>
  `Your wallet now has ${fmtAmount(a.book.wc)} XLM collateral and ${fmtAmount(a.book.wd)} debt on the pool; your account ${fmtAmount(a.book.ac)} XLM and ${fmtAmount(a.book.ad)}.`;

/**
 * The fallback: what the pool positions say a move did, from the state it was
 * planned on and chain state read after. Interest only ever raises both
 * positions, so a lower collateral or debt on the wallet means the move
 * landed; a cancel landed when its auction is gone.
 */
export function positionsOutcome(before: MigrateState, after: MigrateState, t: MigrateTx): { landed: boolean; text: string } {
  const landed =
    t.kind === "cancel-auction"
      ? (t.auctionOf === "wallet" ? before.auctions.wallet && !after.auctions.wallet : before.auctions.account && !after.auctions.account)
      : after.book.wc < before.book.wc || after.book.wd < before.book.wd;
  const now = positionsLine(after);
  return {
    landed,
    text: landed
      ? `They show it landed. ${now}`
      : `They show it has not landed. ${now} It can still land until its time bound runs out (5 minutes); a new review plans from what is on chain then, and only one of the two can land, since both use your wallet's next sequence number.`,
  };
}

/** The next transaction of a move, planned from chain state read now. null when the wallet's loan is already gone. */
export async function nextMigrateTx(c: Chain, st: Deployment, wallet: string, account: string, n: number): Promise<{ state: MigrateState; tx: MigrateTx; plan: Plan; remaining: number } | null> {
  const state = await readMigrateState(c, st, wallet, account);
  if (walletLoanGone(state) && !state.auctions.wallet && (!state.auctions.account || accountAuctionNotice(state))) return null;
  const all = planFromState(state, n);
  const tx = all[0]!;
  return { state, tx, plan: migratePlan(st, wallet, account, state.salt!, tx, n, n - 1 + all.length), remaining: all.length };
}

/**
 * A plain wallet loan on the pool: the wallet supplies and borrows for itself
 * (submit(wallet, wallet, wallet)). For test keys and drills, so there is a
 * wallet loan to move.
 */
export function walletLoanPlan(st: Deployment, wallet: string, collateral: bigint, borrow: bigint, hfAtOpen: bigint): Plan {
  const reqs = [request(REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, collateral), request(REQ.BORROW, st.assets.pusd!.sac, borrow)];
  return {
    id: "wallet-loan",
    title: "Open a test loan from your wallet",
    summary: [
      `Supplies ${fmtAmount(collateral)} XLM from your wallet itself (not a Parachute account) and borrows ${fmtAmount(borrow)} ${st.assets.pusd!.code} to your wallet, at about HF ${fmtHf(hfAtOpen)}.`,
      "This is the kind of loan most Blend users have today. The next steps move it into a Parachute account.",
    ],
    build: {
      kind: "soroban",
      op: Operation.invokeContractFunction({ contract: st.contracts.pool!, function: "submit", args: [sv.addr(wallet), sv.addr(wallet), sv.addr(wallet), sv.vec(reqs)] }),
      readWrite: poolEmissionKeys(st),
      cpuMarginPct: POOL_SUBMIT_CPU_MARGIN_PCT,
    },
  };
}
