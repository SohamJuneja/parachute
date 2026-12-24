// The browser demo: everything runs client-side on testnet with throwaway keys.
//
// - Four keys are generated here and funded by friendbot: two loan owners,
//   the keeper (the visitor) and a price setter. No key leaves the page.
// - demo_oracle.set_price is public while no run holds the oracle lock
//   (contracts/mocks/demo_oracle), so the price setter moves XLM along the path.
// - Each account keeps its 400 PUSD reserve out of its own 1,710 PUSD borrow
//   and sends the other 1,310 to the PUSD issuer. Sending an asset back to its
//   issuer burns it (developers.stellar.org/docs/learn/fundamentals/
//   stellar-data-structures/assets#deleting-or-burning-assets), so no issuer
//   key and no trustline is needed.
// - The rescue, the auction mirror, health and equity come from
//   @parachute/core, the same code the CLI runs.
//
// The oracle is shared by every visitor, so a run takes its lock (40 ledgers,
// about 200 s) once its keys are funded, renews it before each step and
// releases it after the last step, or in a finally block when a step fails.
// While another visitor holds it, the run shows how long is left (expiry
// ledger minus the latest ledger, at 5 s per ledger), polls every 5 s and
// starts by itself when the lock frees (packages/core/src/oracle-lock.ts).
// Each step still reads its price back after setting it, as a check.

import {
  type Deployment,
  type StaticDeployment,
  mergeDeployment,
  type FillQuote,
  Keeper,
  NotWorthIt,
  Liquidator,
  REQ,
  S7,
  type Chain,
  type Equity,
  type Market,
  type Sent,
  deployContract,
  describeError,
  ensureFreshPrices,
  equity,
  equityAfterFill,
  ErrorNamer,
  firstProfitable,
  fmt7,
  healthFactor,
  invoke,
  lastPrice,
  LOCK_TTL_LEDGERS,
  makeChain,
  OracleLock,
  quoteFill,
  readMarket,
  readPositions,
  request,
  setPrice,
  sv,
  txLink,
} from "@parachute/core";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import deploymentJson from "../../../deployments/testnet.json";
import evidence from "../../../docs/evidence.json";

// The static infra file only (deployments/testnet.json); per-run state never reaches the web build.
export const st: Deployment = mergeDeployment(deploymentJson as StaticDeployment);
const XLM = st.assets.xlm!.sac;
const PUSD = st.assets.pusd!.sac;
const POOL = st.contracts.pool!;
const GUARD = st.contracts.guard!;
const DELEGATE = st.contracts.rescue_delegate!;

export const EXPLORER = "https://stellar.expert/explorer/testnet";
// The realised numbers of the last `npm run demo:full`, which writes docs/evidence.json.
// `current` is false if that run used an earlier pool than the one this page drives.
export const FULL_RUN = {
  change: evidence.twinChange.usd,
  protectedChange: evidence.protectedChange.usd,
  k: evidence.k,
  fillUrl: evidence.txs.fill.url,
  date: evidence.date.slice(0, 10),
  current: evidence.contracts.pool === POOL,
};

// Guard registration for the protected account (as the CLI demo uses).
const TRIGGER = 10_500_000n; // HF 1.05
const TARGET = 11_500_000n; // HF 1.15
const CAP = 500n * S7;
const COLLATERAL = 10_000n * S7;
const BORROW = 1_710n * S7;
const KEEP = 400n * S7;

export type StepDef = { id: string; price: bigint; label: string; caption: string };
export const STEPS: StepDef[] = [
  {
    id: "open",
    price: 3_000_000n,
    label: "Open both loans",
    caption: "Both accounts supply 10,000 XLM at $0.30 and borrow 1,710 PUSD, keeping 400 PUSD as a reserve. Only the protected one registers a rescue delegate.",
  },
  {
    id: "crash1",
    price: 2_450_000n,
    label: "Crash to $0.245",
    caption: "Both loans fall below the 1.05 trigger. You, the keeper, rescue the protected loan from its own reserve and earn the fee.",
  },
  {
    id: "crash2",
    price: 2_250_000n,
    label: "Crash to $0.225",
    caption: "The unprotected loan drops below HF 1.0. A liquidation auction opens on it. The protected loan is still above 1.0.",
  },
  {
    id: "recover",
    price: 3_000_000n,
    label: "Recover to $0.30",
    caption: "The price comes back. The protected loan kept its XLM. The unprotected loan's projected auction fill sold XLM at the bottom.",
  },
];

export type LogKind = "tx" | "info" | "warn" | "error";
export type LogEntry = { id: number; at: number; kind: LogKind; text: string; hash?: string };
export type Card = { hf: bigint; xlmHeld: bigint; debt: bigint; reserve: bigint; equity: bigint; auctionOpen: boolean };
export type Projection = { k: number; change: bigint; equity: bigint; xlmHeld: bigint; quote: FillQuote };

export type DemoState = {
  status: "idle" | "running" | "done" | "error";
  /** set while another visitor holds the oracle lock and this run waits for it */
  waiting: { secondsLeft: number; holder: string } | null;
  /** total time this run spent waiting for the oracle lock */
  waitedMs: number;
  /** steps completed (0..4) */
  done: number;
  active: number | null;
  price: bigint | null;
  keeper: string | null;
  feeEarned: bigint;
  rescueHash: string | null;
  accounts: { protected: string | null; unprotected: string | null };
  cards: { protected: Card | null; unprotected: Card | null };
  start: { protected: bigint | null; unprotected: bigint | null };
  result: { protectedChange: bigint; protectedEquity: bigint; projections: Projection[] } | null;
  auction: { percent: number; window: [number, number]; lotXlm: bigint; bidPusd: bigint; hash: string } | null;
  log: LogEntry[];
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
};

const initial = (): DemoState => ({
  status: "idle",
  waiting: null,
  waitedMs: 0,
  done: 0,
  active: null,
  price: null,
  keeper: null,
  feeEarned: 0n,
  rescueHash: null,
  accounts: { protected: null, unprotected: null },
  cards: { protected: null, unprotected: null },
  start: { protected: null, unprotected: null },
  result: null,
  auction: null,
  log: [],
  startedAt: null,
  finishedAt: null,
  error: null,
});

const usd2 = (v: bigint): string => {
  // 7-decimal USD to dollars and cents, half away from zero.
  const neg = v < 0n;
  const a = neg ? -v : v;
  const cents = (a + 50_000n) / 100_000n;
  return `${neg ? "-" : ""}$${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
};
const num = (v: bigint, dp = 2): string => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const scale = 10n ** BigInt(7 - dp);
  const r = (a + scale / 2n) / scale;
  const p = 10n ** BigInt(dp);
  return `${neg ? "-" : ""}${(r / p).toLocaleString("en-US")}${dp ? `.${(r % p).toString().padStart(dp, "0")}` : ""}`;
};
export const fmt = { usd: usd2, num, hf: (v: bigint) => (v > 1_000n * S7 ? "no debt" : num(v, 3)), price: (v: bigint) => `$${num(v, 3)}` };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomSalt = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

export class DemoRun {
  private state: DemoState = initial();
  private readonly listeners = new Set<(s: DemoState) => void>();
  private nextLogId = 1;
  private readonly chain: Chain;
  private readonly namer = new ErrorNamer(st);
  private keys: { ownerP: Keypair; ownerU: Keypair; keeper: Keypair; setter: Keypair } | null = null;
  private keeper: Keeper | null = null;
  private auctionQuotes: { m: Market } | null = null;
  private lock: OracleLock | null = null;

  constructor() {
    this.chain = makeChain({
      rpcUrl: st.network.rpc,
      passphrase: Networks.TESTNET,
      explorer: EXPLORER,
      // Detail lines from the shared keeper code go to the browser console.
      log: (m) => console.info(`[parachute] ${m}`),
      print: (m) => console.info(`[parachute] ${m}`),
      // A retried transient RPC failure (timeout, rate limit, TRY_AGAIN_LATER, tx not yet found).
      warn: (m) => this.push("warn", `Network hiccup, retrying: ${m}`),
    });
  }

  get snapshot(): DemoState {
    return this.state;
  }

  subscribe(fn: (s: DemoState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<DemoState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }

  private push(kind: LogKind, text: string, hash?: string): void {
    const e: LogEntry = { id: this.nextLogId++, at: Date.now(), kind, text, hash };
    this.set({ log: [...this.state.log, e] });
  }

  private tx(text: string, sent: { hash: string } | { txHash: string }): void {
    this.push("tx", text, "hash" in sent ? sent.hash : sent.txHash);
  }

  /** "Run the crash": every remaining step with a short pause between them. */
  async runAll(pauseMs = 1500): Promise<void> {
    while (this.state.done < STEPS.length && this.state.status !== "error") {
      await this.runStep(this.state.done);
      if (this.state.done < STEPS.length) await sleep(pauseMs);
    }
  }

  async runStep(i: number): Promise<void> {
    if (i !== this.state.done || this.state.active !== null) return;
    if (this.state.status === "error") return;
    const def = STEPS[i]!;
    this.set({ status: "running", active: i, startedAt: this.state.startedAt ?? Date.now() });
    const last = i + 1 === STEPS.length;
    let failure: { e: unknown } | null = null;
    try {
      // open() takes the lock once its keys are funded; later steps renew it first.
      if (def.id !== "open") await this.holdLock();
      if (def.id === "open") await this.open();
      else if (def.id === "crash1") await this.crash1();
      else if (def.id === "crash2") await this.crash2();
      else await this.recover();
    } catch (e) {
      failure = { e };
    } finally {
      // Free the oracle BEFORE the page reports the end: a visitor (or the e2e
      // check) may close the tab the moment it sees "done" or "error", and a
      // release still in flight then never lands, leaving the lock to expire.
      if (failure || last) await this.releaseLock();
    }
    if (failure) {
      const msg = this.describe(failure.e);
      this.push("error", `${def.label} failed: ${msg}`);
      this.set({ status: "error", active: null, waiting: null, error: msg });
      console.warn(`[parachute] ${def.label} failed: ${msg}`);
      return;
    }
    this.set({ done: i + 1, active: null, status: last ? "done" : "running", finishedAt: last ? Date.now() : null });
  }

  // ---------- steps ----------

  private async open(): Promise<void> {
    const c = this.chain;
    const keys = { ownerP: Keypair.random(), ownerU: Keypair.random(), keeper: Keypair.random(), setter: Keypair.random() };
    this.keys = keys;
    this.keeper = new Keeper(c, st, keys.keeper);
    this.set({ keeper: keys.keeper.publicKey() });
    this.push("info", "Generated four throwaway testnet keys in this tab: two loan owners, you (the keeper) and a price setter.");

    const named: [Keypair, string][] = [
      [keys.keeper, "your keeper key"],
      [keys.setter, "the price setter"],
      [keys.ownerP, "the protected loan's owner"],
      [keys.ownerU, "the unprotected loan's owner"],
    ];
    const funded = await Promise.all(named.map(([k]) => c.server.fundAddress(k.publicKey())));
    named.forEach(([, who], j) => this.tx(`Friendbot funded ${who}.`, funded[j]!));

    // The price setter holds the oracle lock for the whole run (set_price checks the caller).
    this.lock = new OracleLock(c, st, keys.setter, { ttl: LOCK_TTL_LEDGERS, onWait: (w) => this.onLockWait(w.secondsLeft, w.holder, w.cooldown === true) });
    const got = await this.lock.acquire();
    this.lockTaken(got.waitedMs, got.sent, "Took the shared oracle's lock for 40 ledgers (about 200 s), so no other visitor moves the price during this run.");

    for (const r of await ensureFreshPrices(c, st, keys.setter)) this.tx("Re-stamped a stale oracle price (prices older than 1 hour).", r);
    await this.ensurePrice(STEPS[0]!.price);
    const trust = await this.keeper.ensureTrustline();
    if (trust) this.tx("You opened a PUSD trustline so the guard can pay you the rescue fee.", trust);

    const [p, u] = await Promise.all([this.openLoan("protected", keys.ownerP, true), this.openLoan("unprotected", keys.ownerU, false)]);
    this.set({ accounts: { protected: p, unprotected: u } });
    await this.refresh();
    const cards = this.state.cards;
    this.set({ start: { protected: cards.protected!.equity, unprotected: cards.unprotected!.equity } });
  }

  private async openLoan(role: "protected" | "unprotected", owner: Keypair, protectedLoan: boolean): Promise<string> {
    const c = this.chain;
    const Role = role === "protected" ? "Protected" : "Unprotected";
    const dep = await deployContract(
      c,
      owner,
      st.wasm.account!,
      randomSalt(),
      [sv.addr(owner.publicKey()), protectedLoan ? sv.addr(DELEGATE) : sv.void()],
      `deploy ${role} account`,
    );
    const acct = dep.id;
    this.namer.addAccount(acct, `${role} account`);
    if (dep.hash)
      this.tx(
        protectedLoan
          ? `${Role}: deployed a smart account with the Parachute rescue delegate.`
          : `${Role}: deployed the same smart account with no rescue delegate.`,
        { hash: dep.hash },
      );
    this.tx(`${Role}: friendbot sent the account 10,000 XLM.`, await c.server.fundAddress(acct));

    const sign = { owners: { [acct]: owner.publicKey() } };
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    this.tx(`${Role}: supplied 10,000 XLM as collateral to the Blend pool.`, await invoke(c, owner, POOL, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign));
    this.tx(`${Role}: borrowed 1,710 PUSD (HF 1.25 at $0.30).`, await invoke(c, owner, POOL, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign));
    this.tx(
      `${Role}: spent 1,310 PUSD (sent to the PUSD issuer, which burns it) and kept 400 PUSD as its reserve.`,
      await invoke(c, owner, PUSD, "transfer", [sv.addr(acct), sv.addr(st.assets.pusd!.issuer!), sv.i128(BORROW - KEEP)], sign),
    );
    if (protectedLoan) {
      this.tx(
        `${Role}: registered with the guard (trigger HF 1.05, target 1.15, cap 500 PUSD).`,
        await invoke(c, owner, GUARD, "register", [sv.addr(acct), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign),
      );
    }
    return acct;
  }

  private async crash1(): Promise<void> {
    await this.ensurePrice(STEPS[1]!.price);
    await this.refresh();
    const acct = this.state.accounts.protected!;
    const s = await this.keeper!.status(acct);
    if (!s) throw new Error("the protected account is not registered with the guard");
    if (s.hf >= s.cfg.trigger) {
      this.push("warn", `The protected loan is at HF ${fmt.hf(s.hf)}, not below the 1.05 trigger: the shared oracle moved. Nothing to rescue.`);
      return;
    }
    let r;
    try {
      r = await this.keeper!.rescue("protected", acct, DELEGATE);
    } catch (e) {
      if (!(e instanceof NotWorthIt)) throw e;
      this.push("warn", `Keeper ${e.message}: the PUSD fee does not cover the network fee, so no keeper will send this rescue.`);
      return;
    }
    this.tx(
      `You rescued the protected loan: repaid ${num(r.report.repaid)} PUSD from its own reserve, HF ${fmt.hf(r.report.hf_before)} to ${fmt.hf(r.report.hf_after)}, and earned ${num(r.report.fee, 4)} PUSD.`,
      { hash: r.hash },
    );
    this.set({ feeEarned: this.state.feeEarned + r.keeperDelta, rescueHash: r.hash });
    await this.refresh();
  }

  private async crash2(): Promise<void> {
    const c = this.chain;
    await this.ensurePrice(STEPS[2]!.price);
    await this.refresh();
    const acct = this.state.accounts.unprotected!;
    const liq = new Liquidator(c, st, this.keys!.setter, 0n);
    const hf = await healthFactor(c, st, this.src, acct);
    if (hf >= S7) throw new Error(`the unprotected loan is at HF ${fmt.hf(hf)}, not below 1.0 (the shared oracle moved)`);
    const created = await liq.createAuction({ name: "unprotected", account: acct, delegate: null });
    const lotXlm = created.auction.lot[XLM] ?? 0n;
    const bidPusd = created.auction.bid[PUSD] ?? 0n;
    this.tx(
      `A liquidation auction opened on the unprotected loan: ${created.percent}% of the position (Blend allows ${created.window[0]} to ${created.window[1]}%), up to ${num(lotXlm)} XLM of collateral for ${num(bidPusd)} PUSD of its debt.`,
      { hash: created.hash },
    );
    this.set({ auction: { percent: created.percent, window: created.window, lotXlm, bidPusd, hash: created.hash } });
    this.auctionQuotes = { m: await readMarket(c, st, this.src) };
    await this.refresh();
  }

  private async recover(): Promise<void> {
    const c = this.chain;
    await this.ensurePrice(STEPS[3]!.price);
    const acctU = this.state.accounts.unprotected!;
    const liq = new Liquidator(c, st, this.keys!.setter, 0n);
    const auction = await liq.getAuction(acctU);

    // Projection from the live auction (read from chain) with the crash-time market.
    const projections: Projection[] = [];
    const mEnd = await readMarket(c, st, this.src);
    if (auction && this.auctionQuotes) {
      const mCrash = this.auctionQuotes.m;
      const kFirst = firstProfitable(auction, mCrash) ?? 175;
      const [pos, eq] = await Promise.all([readPositions(c, st, this.src, acctU), equity(c, st, this.src, acctU, STEPS[3]!.price, mEnd)]);
      for (const k of [kFirst, 200]) {
        const q = quoteFill(auction, k, mCrash);
        const e = equityAfterFill(BigInt(pos.collateral["0"] ?? 0n), BigInt(pos.liabilities["1"] ?? 0n), eq.pusdBalance, eq.walletXlm, q, mEnd, XLM, PUSD, STEPS[3]!.price);
        projections.push({ k, quote: q, equity: e.equity, xlmHeld: e.xlm, change: e.equity - this.state.start.unprotected! });
      }
      // Cleanup: healthy again, the owner deletes its open auction (request 9,
      // pool/src/pool/actions.rs:267-275) so no stale auction stays in the shared pool.
      const owner = this.keys!.ownerU;
      const sign = { owners: { [acctU]: owner.publicKey() } };
      const r = await invoke(c, owner, POOL, "submit", [sv.addr(acctU), sv.addr(acctU), sv.addr(acctU), sv.vec([request(REQ.DELETE_LIQUIDATION, PUSD, 0n)])], sign);
      this.tx("Cleanup: healthy again, the unprotected owner deleted its open auction so no stale auction stays in the shared pool. Its fill is projected below.", r);
    }
    await this.refresh();
    const now = this.state.cards.protected!.equity;
    this.set({ result: { protectedChange: now - this.state.start.protected!, protectedEquity: now, projections } });
  }

  // ---------- oracle lock ----------

  private onLockWait(secondsLeft: number, holder: string, cooldown: boolean): void {
    // cooldown: this run held the oracle for its 120-ledger maximum (demo_oracle MAX_HOLD_LEDGERS).
    const text = cooldown
      ? `This run held the shared oracle for its 120-ledger maximum, so it is free for other visitors for about ${secondsLeft}s`
      : `Another visitor is running the crash, about ${secondsLeft}s left`;
    if (!this.state.waiting) this.push("info", `${text}. This run starts by itself when the oracle frees (checking every 5 s).`);
    this.set({ waiting: { secondsLeft, holder } });
  }

  private lockTaken(waitedMs: number, sent: { hash: string }, text: string): void {
    if (this.state.waiting) this.push("info", `The oracle is free after ${Math.round(waitedMs / 1000)} s of waiting. Starting.`);
    this.set({ waiting: null, waitedMs: this.state.waitedMs + waitedMs });
    this.tx(text, sent);
  }

  /** Renews this run's lock; if it lapsed (a long pause between steps), takes it again, waiting if needed. */
  private async holdLock(): Promise<void> {
    if (!this.lock) throw new Error("no oracle lock: run step 1 first");
    const r = await this.lock.renew();
    if (r.reacquired) this.lockTaken(r.waitedMs, r.sent, "The oracle lock had lapsed between steps: took it again for 40 ledgers.");
    else this.tx("Renewed the oracle lock for 40 more ledgers.", r.sent);
  }

  /** Frees the oracle for the next visitor. A failure here is logged, never thrown: the lock expires anyway. */
  private async releaseLock(): Promise<void> {
    const lock = this.lock;
    if (!lock) return;
    this.lock = null;
    try {
      this.tx("Released the oracle lock for the next visitor.", await lock.release());
    } catch (e) {
      this.push("warn", `Could not release the oracle lock (it expires by itself within 40 ledgers): ${this.describe(e)}`);
    }
  }

  // ---------- helpers ----------

  private get src(): string {
    return this.keys!.setter.publicKey();
  }

  /** Idempotent: set the price this step expects, read it back, re-set once if another run moved it. */
  private async ensurePrice(price: bigint): Promise<void> {
    const c = this.chain;
    const setter = this.keys!.setter;
    this.tx(`Set XLM to ${fmt.price(price)} on the shared demo oracle.`, await setPrice(c, st, setter, XLM, price));
    const back = await lastPrice(c, st, setter.publicKey(), XLM);
    if (back?.price !== price) {
      this.push("warn", `Read back ${back ? fmt.price(back.price) : "nothing"}: another visitor moved the shared oracle. Re-setting once.`);
      this.tx(`Re-set XLM to ${fmt.price(price)}.`, await setPrice(c, st, setter, XLM, price));
    }
    this.set({ price });
  }

  private async card(account: string, m: Market): Promise<Card> {
    const c = this.chain;
    const liq = new Liquidator(c, st, this.keys!.setter, 0n);
    const [hf, eq, auction] = await Promise.all([healthFactor(c, st, this.src, account, m), equity(c, st, this.src, account, undefined, m), liq.getAuction(account)]);
    return cardFrom(hf, eq, auction !== undefined);
  }

  private async refresh(): Promise<void> {
    const { protected: p, unprotected: u } = this.state.accounts;
    if (!p || !u) return;
    const m = await readMarket(this.chain, st, this.src);
    const [cp, cu] = await Promise.all([this.card(p, m), this.card(u, m)]);
    this.set({ cards: { protected: cp, unprotected: cu } });
  }

  /** A failure as text: contract errors by name, host messages, RPC codes (core describeError). */
  private describe(e: unknown): string {
    return describeError(e, this.namer);
  }

  txUrl(hash: string): string {
    return txLink(this.chain, hash);
  }
}

function cardFrom(hf: bigint, eq: Equity, auctionOpen: boolean): Card {
  return { hf, xlmHeld: eq.collateralXlm + eq.walletXlm, debt: eq.liabilityPusd, reserve: eq.pusdBalance, equity: eq.equity, auctionOpen };
}

export { fmt7, type Sent };
