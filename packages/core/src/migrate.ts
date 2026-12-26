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
import { type Chain, fmt7, prepareOp, REQ, request, sv, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { HF_NO_DEBT } from "./market.ts";
import { fmtAmount, fmtHf, hfFrom, type LoanMarket, type Plan, readMarketView, short } from "./protect.ts";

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

export type MigrateStep = { withdraw: bigint; borrow: bigint };
/** Underlying amounts: wallet collateral / debt, account collateral / debt. */
export type MigrateBook = { wc: bigint; wd: bigint; ac: bigint; ad: bigint };
export type MigrateTx = {
  /** "collect": the wallet withdraws the dust a closing transaction left, to itself (no migrator call) */
  kind: "migrate" | "collect";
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
  if (ownRepay > 0n) {
    if (ownRepay < wd + borrowMargin(wd) - 100n) throw new CannotMigrate("own repay below the debt: use the step plan");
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
  if (hfFrom(wc, wd, m) <= floor) throw new CannotMigrate(`the wallet's HF ${fmtHf(hfFrom(wc, wd, m))} is at or under the floor ${fmtHf(floor)}: repay some debt first`);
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
};

/** The wallet's and the account's positions on the pool, in underlying units (Blend's rounding). */
export async function readMigrateState(c: Chain, st: Deployment, wallet: string, account: string): Promise<MigrateState> {
  const pool = st.contracts.pool!;
  const coll = st.assets.xlm!.sac;
  const debt = st.assets.pusd!.sac;
  const [market, rx, rp, pw, pa, held] = await Promise.all([
    readMarketView(c, st),
    view<Reserve>(c, pool, "get_reserve", [sv.addr(coll)]),
    view<Reserve>(c, pool, "get_reserve", [sv.addr(debt)]),
    view<PoolPositions>(c, pool, "get_positions", [sv.addr(wallet)]),
    view<PoolPositions>(c, pool, "get_positions", [sv.addr(account)]),
    view<bigint>(c, debt, "balance", [sv.addr(wallet)]).catch(() => 0n),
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
  if (w.c === 0n && w.d === 0n) problems.push("the wallet has no loan on this pool");
  return {
    wallet,
    account,
    market,
    book: { wc: w.c, wd: w.d, ac: a.c, ad: a.d },
    walletDebtHeld: BigInt(held),
    problems,
    walletHf: w.d === 0n ? HF_NO_DEBT : hfFrom(w.c, w.d, market),
  };
}

// ---------- transactions ----------

/** The migrator.migrate call for one planned transaction. */
export function migrateOp(st: Deployment, wallet: string, account: string, t: MigrateTx): xdr.Operation {
  if (t.kind === "collect") {
    // i64::MAX: Blend caps a withdrawal at the position (actions.rs:371-376). Only the wallet authorizes this one.
    const all = request(REQ.WITHDRAW_COLLATERAL, st.assets.xlm!.sac, 9_223_372_036_854_775_807n);
    return Operation.invokeContractFunction({ contract: st.contracts.pool!, function: "submit", args: [sv.addr(wallet), sv.addr(wallet), sv.addr(wallet), sv.vec([all])] });
  }
  const steps = t.steps.map((s) => sv.struct({ withdraw: sv.i128(s.withdraw), borrow: sv.i128(s.borrow) }));
  return Operation.invokeContractFunction({
    contract: st.contracts.migrator!,
    function: "migrate",
    args: [sv.addr(wallet), sv.addr(account), sv.addr(st.assets.xlm!.sac), sv.i128(t.ownRepay), sv.vec(steps), t.last === null ? sv.void() : sv.i128(t.last), sv.i128(t.minHf)],
  });
}

export function migratePlan(st: Deployment, wallet: string, account: string, t: MigrateTx, n: number, total: number): Plan {
  const coll = st.assets.xlm!.code === "native" ? "XLM" : st.assets.xlm!.code;
  const debt = st.assets.pusd!.code;
  const moved = t.steps.reduce((s, x) => s + x.withdraw, 0n) + (t.last ?? 0n);
  const closing = t.end.wd === 0n;
  if (t.kind === "collect") {
    return {
      id: `migrate-${n}`,
      title: total === 1 ? "Collect the last of your wallet's collateral" : `Move your loan: transaction ${n} of ${total}, collect the dust`,
      summary: [
        `Your wallet owes nothing on the pool now. It still holds a few stroops of ${coll} collateral there, left so the move never depended on the ledger it landed in. This withdraws them to your wallet.`,
        "Only your wallet is involved: no Parachute contract is called.",
      ],
      build: { kind: "soroban", op: migrateOp(st, wallet, account, t), cpuMarginPct: MIGRATE_CPU_MARGIN_PCT },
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
          `Inside the transaction both loans dip to about HF ${fmtHf(MIGRATE_FLOOR)} and back; nothing in between can be seen or acted on by anyone, and if any step fails, nothing happens at all.`,
        ];
  return {
    id: `migrate-${n}`,
    title: total === 1 ? "Move your loan into your account" : `Move your loan: transaction ${n} of ${total}`,
    summary: [...summary, `The migrator (${short(st.contracts.migrator!)}) never holds your funds: tokens go only between the pool, your wallet and your account, and it checks that before it finishes.`],
    build: { kind: "soroban", op: migrateOp(st, wallet, account, t), owners: { [account]: wallet }, cpuMarginPct: MIGRATE_CPU_MARGIN_PCT },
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
  if (s.problems.length) throw new CannotMigrate(s.problems.join("; "));
  const txs = planMigration(s.book, s.walletDebtHeld, s.market);
  const first = await prepareOp(c, s.wallet, migrateOp(st, s.wallet, s.account, txs[0]!), "migrate (estimate)", txs[0]!.kind === "collect" ? { cpuMarginPct: MIGRATE_CPU_MARGIN_PCT } : { owners: { [s.account]: s.wallet }, cpuMarginPct: MIGRATE_CPU_MARGIN_PCT });
  const firstFee = BigInt(first.fee);
  const laterFees = txs.slice(1).map((t) => (t.kind === "collect" ? COLLECT_FEE : LATER_TX_FEE.base + LATER_TX_FEE.perStep * BigInt(t.steps.length)));
  const totalFee = laterFees.reduce((a, b) => a + b, firstFee);
  const steps = txs.reduce((n, t) => n + t.steps.length, 0);
  const collects = txs.filter((t) => t.kind === "collect").length;
  const text =
    `${txs.length} transaction${txs.length === 1 ? "" : "s"}${collects ? ` (the last collects a few stroops of dust to your wallet)` : ""}, ${steps} step${steps === 1 ? "" : "s"}, one approval each. ` +
    `Network fees about ${fmt7(totalFee)} XLM in all: ${fmt7(firstFee)} for the first (simulated now, it also pays rent for your account's new pool entries)` +
    (laterFees.length ? `, about ${fmt7(laterFees[0]!)} for each later one (estimated from its steps; each is simulated again before you sign it)` : "") +
    ". You pay what each transaction uses, at most the fee it shows when you sign.";
  return { txs, firstFee, laterFees, totalFee, text };
}

/** The next transaction of a move, planned from chain state read now. null when the wallet's loan is already gone. */
export async function nextMigrateTx(c: Chain, st: Deployment, wallet: string, account: string, n: number): Promise<{ state: MigrateState; tx: MigrateTx; plan: Plan; remaining: number } | null> {
  const state = await readMigrateState(c, st, wallet, account);
  if (state.book.wc === 0n && state.book.wd === 0n) return null;
  if (state.problems.length) throw new CannotMigrate(state.problems.join("; "));
  const all = planMigration(state.book, n === 1 ? state.walletDebtHeld : 0n, state.market);
  const tx = all[0]!;
  return { state, tx, plan: migratePlan(st, wallet, account, tx, n, n - 1 + all.length), remaining: all.length };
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
    build: { kind: "soroban", op: Operation.invokeContractFunction({ contract: st.contracts.pool!, function: "submit", args: [sv.addr(wallet), sv.addr(wallet), sv.addr(wallet), sv.vec(reqs)] }) },
  };
}
