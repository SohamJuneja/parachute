// Parachute keeper core (the CLI is keeper/src/keeper.ts; the demos drive it directly).
//
// For each watched account with a rescue delegate:
// guard.health; if HF < the account's trigger, guard.quote and then
// guard.rescue(account, keeper, amount, suggested_fee), authorized for the
// account through its rescue delegate (CAP-71 delegated auth). amount is
// needed_amount, or, when the cap or the balance stops short of it, exactly
// the most guard.rescue accepts: min(cap, balance - fee, needed * 1.01)
// (contracts/guard/src/lib.rs, rescue; a smaller partial is RescueTooSmall 317).
//   a) simulate in a recording auth mode with the keeper as source
//   b) wrap the account's recorded entries with buildWithDelegatesEntry
//      (rescue_delegate attached, Void signatures, validUntil = latest + 60);
//      for an OpenZeppelin smart account protected by the Parachute policy,
//      sign them instead with the policy's two rule ids and no signers (oz.ts)
//   c) re-simulate in enforce mode, assemble, sign as the keeper, submit, poll
// Before c)'s submit the keeper checks the economics (economics.ts): when the
// PUSD fee is worth less than 1.5x the simulated network fee in XLM, at the
// oracle's prices, it does not send and logs "skipped: not worth it".
//
// SDK references (@stellar/stellar-sdk 17.4.0, lib/esm/): buildWithDelegatesEntry
// base/auth.d.ts:290-314; simulateTransaction authMode rpc/server.d.ts:681-732;
// assembleTransaction keeps supplied auth rpc/transaction.js:80-87.

import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  buildWithDelegatesEntry,
  Contract,
  type Keypair,
  Operation,
  type Transaction,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { blendEmissionKeys, type Chain, classic, fmt7, NeedsRestore, read, restoreFromPreamble, sendAndPoll, type Sent, sv, TxFailed, txLink, withCpuMargin, withFeeMargin, withReadWrite } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { describeError, ErrorNamer, fmtErrors, hostMessages, type NamedError } from "./errors.ts";
import { NotWorthIt, rescueWorth, type Worth } from "./economics.ts";
import { pausedSkipClear, pausedSkipDue } from "./keeper-state.ts";
import { lastPrice } from "./prices.ts";
import { type AccountAuth, NotProtected, ozKeeperEntry, ozPaused, ozRescueRuleIds, ozRules, type OzRules, ozWasms } from "./oz.ts";
import { ozRuleCheck } from "./ttl.ts";

/** A rescue transaction that was sent and failed; `onChain`: it was included and its fee charged; `errors`: the contract error that failed it (ErrorNamer.fromEvents), if any. */
export class RescueTxFailed extends Error {
  readonly onChain: boolean;
  readonly errors: NamedError[];
  constructor(message: string, onChain: boolean, errors: NamedError[] = []) {
    super(message);
    this.onChain = onChain;
    this.errors = errors;
  }
}

/** A delegate (a Parachute account, as callers before OZ support pass it) or an AccountAuth. */
export type AuthArg = string | AccountAuth;
const asAuth = (a: AuthArg): AccountAuth => (typeof a === "string" ? { type: "parachute", delegate: a } : a);

const VALID_FOR_LEDGERS = 60;
/**
 * Restores prepare() sends before it gives up. A simulation that still asks
 * for a restore after this many (an entry archived again, or an RPC that keeps
 * answering with a restorePreamble) would otherwise make the keeper pay for
 * restores forever.
 */
export const MAX_PREPARE_RESTORES = 2;
/** guard NEEDED_SLACK_BPS (contracts/guard/src/lib.rs). */
const NEEDED_SLACK_BPS = 100n;
export type AccountConfig = { trigger: bigint; target: bigint; cap: bigint };
export type Quote = {
  hf: bigint;
  needed_amount: bigint;
  amount: bigint;
  fee_bps: bigint;
  max_fee: bigint;
  suggested_fee: bigint;
  hf_after: bigint;
};
export type Report = { hf_before: bigint; hf_after: bigint; repaid: bigint; fee_bps: bigint; fee: bigint };

export type Watched = { name: string; account: string; delegate: string | null; auth?: AccountAuth };

/**
 * The enforce-mode simulation of a rescue, assembled for sending. The guard's
 * pool.submit may write the pool's emission entries (EmisData, UserEmis) in
 * the ledger it lands in even where simulation, one ledger earlier, only read
 * them: then the host refuses "trying to access contract data key outside of
 * the footprint" and the rescue fails whole. In a crash the pool is busy and
 * that is the worst time to lose a rescue, so they are declared read-write
 * (chain.ts withReadWrite) and their write fee goes into the resource fee,
 * which the keeper's fee check then counts (estimatedNetworkFee).
 *
 * The same race also changes the instruction count: simulated with no time
 * elapsed, Blend skips the emission update (pool/src/emissions/distributor.rs
 * 160-165), which costs about 290,000 instructions in the ledger where it runs
 * (a TestnetV2 repay: 2,592,936 simulated, refused "instructions exceeds amount
 * specified" in tx f98b223f; 2,863,273 with the update, tx 0e1eef84). A rescue
 * is about 17M, so RESCUE_CPU_MARGIN_PCT (3%, about 510,000) covers it, for
 * about 153 stroops (chain.ts withCpuMargin, FEE_PER_10K_INSTRUCTIONS).
 * Mutates `sim`; returns the unsigned transaction, how many keys moved and the
 * instructions added.
 */
export const RESCUE_CPU_MARGIN_PCT = 3;
export function assembleRescue(tx: Transaction, sim: rpc.Api.SimulateTransactionSuccessResponse, pool: string): { ready: Transaction; moved: number; cpuAdded: number } {
  const cpuAdded = withCpuMargin(sim, RESCUE_CPU_MARGIN_PCT);
  const moved = withReadWrite(sim, blendEmissionKeys(pool));
  return { ready: rpc.assembleTransaction(tx, withFeeMargin(sim)).build(), moved, cpuAdded };
}

/** A rescue built and simulated in enforce mode, signed, not yet sent. */
export type Prepared = {
  quote: Quote;
  amount: bigint;
  fee: bigint;
  partial: boolean;
  sim: rpc.Api.SimulateTransactionSuccessResponse;
  ready: ReturnType<TransactionBuilder["build"]>;
};

/** A rescue that landed: its hash, the guard's report and the XLM fee charged (stroops). */
export type Submitted = { hash: string; report: Report; networkFee: bigint };

export type RescueResult = { hash: string; report: Report; keeperDelta: bigint; networkFee: bigint; keeperPusdAfter: bigint };

export class Keeper {
  readonly namer: ErrorNamer;
  readonly chain: Chain;
  readonly st: Deployment;
  readonly kp: Keypair;
  readonly me: string;
  /** when each paused account's skip was last logged (keeper-state.ts pausedSkipDue) */
  private readonly pausedLog: { pausedLogged?: Record<string, number> } = {};

  constructor(chain: Chain, st: Deployment, kp: Keypair) {
    this.chain = chain;
    this.st = st;
    this.kp = kp;
    this.me = kp.publicKey();
    this.namer = new ErrorNamer(st);
  }

  private read<T>(contract: string, method: string, args: xdr.ScVal[]): Promise<T> {
    return read<T>(this.chain, this.me, contract, method, args);
  }

  pusdBalance(addr: string): Promise<bigint> {
    return this.read<bigint>(this.st.assets.pusd!.sac, "balance", [sv.addr(addr)]);
  }

  /** The fee is paid in PUSD to the keeper's G account, which needs a trustline
   *  (SAC TrustlineMissingError 13 otherwise). */
  async ensureTrustline(): Promise<Sent | undefined> {
    const pusd = new Asset(this.st.assets.pusd!.code, this.st.assets.pusd!.issuer!);
    try {
      await this.pusdBalance(this.me);
      return undefined;
    } catch {
      const r = await classic(this.chain, this.kp, [Operation.changeTrust({ asset: pusd })], `keeper ${pusd.code} trustline`);
      this.chain.log(`keeper ${pusd.code} trustline created: ${txLink(this.chain, r.hash)}`);
      return r;
    }
  }

  /** The account's guard config and HF, or undefined when it is not registered. */
  async status(account: string): Promise<{ cfg: AccountConfig; hf: bigint } | undefined> {
    const guard = this.st.contracts.guard!;
    const cfg = await this.read<AccountConfig | undefined>(guard, "account_config", [sv.addr(account)]);
    if (!cfg) return undefined;
    const hf = await this.read<bigint>(guard, "health", [sv.addr(account)]);
    return { cfg, hf };
  }

  /**
   * True when the owner paused rescues. A Parachute account answers itself
   * (contracts/account `paused`; the rescue would be refused with
   * AccountError::Paused, 103); accounts built before the pause switch have no
   * `paused` function and count as not paused. An OZ account has no pause of its
   * own: the Parachute policy keeps it (`paused(account)`, oz.ts). A read that
   * fails counts as not paused: the rescue is then simulated, and a paused
   * account refuses it there, before anything is sent.
   */
  async paused(account: string, auth?: AuthArg): Promise<boolean> {
    const a = auth === undefined ? undefined : asAuth(auth);
    try {
      if (a?.type === "oz") return (await ozPaused(this.chain, this.me, a.policy, account)) === true;
      return await this.read<boolean>(account, "paused", []);
    } catch {
      return false;
    }
  }

  /** The OZ account's two rule ids from the policy; NotProtected when it reports none. */
  async ozRules(account: string, policy: string): Promise<OzRules> {
    const rules = await ozRules(this.chain, this.me, policy, account);
    if (!rules) throw new NotProtected(`the Parachute policy ${policy.slice(0, 6)} reports no rules for this OpenZeppelin account (removed, or never installed)`);
    return rules;
  }

  /** One pass over `accounts`; returns the rescues that landed. */
  async pass(accounts: Watched[]): Promise<RescueResult[]> {
    const log = this.chain.log;
    const done: RescueResult[] = [];
    for (const u of accounts) {
      const name = u.name;
      const auth: AccountAuth | undefined = u.auth ?? (u.delegate ? { type: "parachute", delegate: u.delegate } : undefined);
      if (!auth) continue;
      const s = await this.status(u.account);
      if (!s) {
        log(`${name}: not registered with the guard, skipped`);
        continue;
      }
      const { cfg, hf } = s;
      if (hf >= cfg.trigger) {
        log(`${name}: HF ${fmt7(hf)} >= trigger ${fmt7(cfg.trigger)}, healthy, nothing to do`);
        continue;
      }
      if (await this.paused(u.account, auth)) {
        if (pausedSkipDue(this.pausedLog, u.account, Date.now())) {
          log(`${name}: HF ${fmt7(hf)} < trigger ${fmt7(cfg.trigger)}, but its owner paused rescues: skipped (logged at most once an hour)`);
        }
        continue;
      }
      pausedSkipClear(this.pausedLog, u.account);
      log(`${name}: HF ${fmt7(hf)} < trigger ${fmt7(cfg.trigger)}, rescuing`);
      try {
        done.push(await this.rescue(name, u.account, auth));
      } catch (e) {
        if (e instanceof NotWorthIt || e instanceof NotProtected) log(`${name}: skipped: ${e.message}`);
        else log(`${name}: rescue FAILED: ${describeError(e, this.namer)}`);
      }
    }
    return done;
  }

  /** Quote, choose the amount, record auth, wrap it for the delegate,
   *  re-simulate in enforce mode, assemble and sign. Nothing is sent but at
   *  most MAX_PREPARE_RESTORES restores; after that it throws NeedsRestore.
   *  `restores`: restores already sent for this rescue (internal).
   *  `auth`: the account's rescue delegate, or an AccountAuth (oz.ts). */
  async prepare(account: string, auth: AuthArg, restores = 0): Promise<Prepared> {
    const { log, server, passphrase } = this.chain;
    const guard = this.st.contracts.guard!;
    const a = asAuth(auth);
    this.namer.addRescued(account, a.type === "oz");
    // An OZ account's rule ids are read fresh: its owner may have removed or replaced the rules since discovery.
    // Then its code and rules are read from the ledger: the rescue runs every policy on the rules it names, so
    // anything attached besides the Parachute policy (or other code) would be a stranger's code in this transaction.
    const rules = a.type === "oz" ? await this.ozRules(account, a.policy) : undefined;
    if (a.type === "oz") {
      const check = await ozRuleCheck(this.chain, { account, policy: a.policy, rules: rules!, pool: this.st.contracts.pool!, debt: this.st.assets.pusd!.sac, ozWasm: ozWasms(this.st) });
      if (!check.ok) throw new NotProtected(`this OpenZeppelin account is not as the Parachute rules leave it: ${check.reason}`);
    }
    const q = await this.read<Quote>(guard, "quote", [sv.addr(account)]);
    log(
      `  quote: hf ${fmt7(q.hf)} needed ${fmt7(q.needed_amount)} amount ${fmt7(q.amount)} ` +
        `fee_bps ${q.fee_bps} max_fee ${fmt7(q.max_fee)} suggested_fee ${fmt7(q.suggested_fee)} hf_after ${fmt7(q.hf_after)}`,
    );
    const fee = q.suggested_fee;
    let amount = q.needed_amount;
    const partial = amount > q.amount;
    if (partial) {
      // The cap or the balance stops short of the target. The guard accepts a
      // rescue that misses the trigger only at its max, so send exactly that.
      // amount >= q.amount, so suggested_fee (for q.amount) stays in the bound.
      const s = await this.status(account);
      if (!s) throw new Error("account is not registered with the guard");
      const balance = await this.pusdBalance(account);
      const bound = (q.needed_amount * (10_000n + NEEDED_SLACK_BPS)) / 10_000n;
      amount = [s.cfg.cap, balance - fee, bound].reduce((a, b) => (b < a ? b : a));
      log(
        `  needed ${fmt7(q.needed_amount)} is above the quoted amount ${fmt7(q.amount)} (cap or balance): ` +
          `partial rescue at the max ${fmt7(amount)} (cap ${fmt7(s.cfg.cap)}, balance ${fmt7(balance)}, fee ${fmt7(fee)})`,
      );
    }

    const op = new Contract(guard).call("rescue", sv.addr(account), sv.addr(this.me), sv.i128(amount), sv.i128(fee));
    const seq = (await server.getAccount(this.me)).sequenceNumber();
    const build = (o: xdr.Operation) =>
      new TransactionBuilder(new Account(this.me, seq), { fee: BASE_FEE, networkPassphrase: passphrase })
        .addOperation(o)
        .setTimeout(120)
        .build();
    const tx = build(op);

    // a) recording simulation. The account's auth is not rooted at the tx's root
    // call (guard.rescue): its two trees start at pool.submit and pusd.transfer,
    // both called by the guard. Plain "record" refuses that on testnet with
    // Error(Auth, InvalidAction): "[recording authorization only] encountered
    // authorization not tied to the root contract invocation for an address. Use
    // `require_auth()` in the top invocation or enable non-root authorization."
    // So the keeper records with "record_allow_nonroot".
    const mode: rpc.Api.SimulationAuthMode = "record_allow_nonroot";
    const sim = await server.simulateTransaction(tx, undefined, mode);
    if (rpc.Api.isSimulationError(sim)) throw this.simFailure(`${mode} simulation`, sim);
    // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it
    // first. The keeper pays for the restore (anyone may) and simulates again.
    if (rpc.Api.isSimulationRestore(sim)) {
      if (restores >= MAX_PREPARE_RESTORES) {
        throw new NeedsRestore(`rescue: the simulation still asks for a restore after ${restores} restores; giving up on this run`);
      }
      await restoreFromPreamble(this.chain, this.kp, sim.restorePreamble, `rescue: archived entries (restore ${restores + 1} of at most ${MAX_PREPARE_RESTORES})`);
      return this.prepare(account, auth, restores + 1);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${mode} simulation: no result`);

    // b) wrap the account's entries with the rescue delegate attached, or sign
    // an OZ account's with the policy's rule ids.
    const entries = sim.result.auth;
    const validUntil = sim.latestLedger + VALID_FOR_LEDGERS;
    const isAccount = (e: xdr.SorobanAuthorizationEntry) =>
      e.credentials.type !== "sorobanCredentialsSourceAccount" &&
      Address.fromScAddress((e.credentials.value as xdr.SorobanAddressCredentials).address).toString() === account;
    const mine = entries.filter(isAccount);
    const other = entries.filter((e) => !isAccount(e) && e.credentials.type !== "sorobanCredentialsSourceAccount");
    log(`  ${mode}: ${entries.length} auth entries, ${mine.length} for the account`);
    for (const e of mine) log(`    ${e.credentials.type}: ${describe(e.rootInvocation)}`);
    if (other.length) throw new Error(`unexpected auth entries for other addresses: ${other.length}`);
    const expected = fee > 0n ? 2 : 1;
    if (mine.length !== expected) throw new Error(`expected ${expected} account entries, got ${mine.length}`);
    const wrapped = await Promise.all(
      mine.map((entry) =>
        a.type === "parachute"
          ? buildWithDelegatesEntry({ entry, validUntilLedgerSeq: validUntil, delegates: [{ address: a.delegate }] })
          : ozKeeperEntry(entry, ozRescueRuleIds(entry, rules!, this.st.contracts.pool!), validUntil, passphrase),
      ),
    );
    const signedAuth = entries.map((e) => (isAccount(e) ? wrapped[mine.indexOf(e)]! : e));

    // c) enforce-mode simulation with the delegated entries, then assemble and sign.
    const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
    const tx2 = build(Operation.invokeHostFunction({ func, auth: signedAuth }));
    const sim2 = await server.simulateTransaction(tx2, undefined, "enforce");
    if (rpc.Api.isSimulationError(sim2)) throw this.simFailure("enforce simulation", sim2);
    if (rpc.Api.isSimulationRestore(sim2)) throw new NeedsRestore("enforce simulation: needs a restore of archived entries");
    if (!rpc.Api.isSimulationSuccess(sim2)) throw new Error("enforce simulation: unexpected response");
    const before = BigInt(sim2.minResourceFee);
    const { ready, moved, cpuAdded } = assembleRescue(tx2, sim2, this.st.contracts.pool!);
    log(`  footprint: ${moved} pool emission ${moved === 1 ? "entry" : "entries"} declared read-write, ${cpuAdded} instructions added (${RESCUE_CPU_MARGIN_PCT}%), resource fee +${fmt7(BigInt(sim2.minResourceFee) - before)} XLM`);
    ready.sign(this.kp);
    return { quote: q, amount, fee, partial, sim: sim2, ready };
  }

  /** Network fee the prepared rescue is expected to cost, in stroops of XLM:
   *  the inclusion fee plus the simulated resource fee (before the 20% margin,
   *  most of which is refunded). */
  static estimatedNetworkFee(p: Prepared): bigint {
    return BigInt(BASE_FEE) + BigInt(p.sim.minResourceFee);
  }

  /** The fee against the network fee, at the oracle's XLM and PUSD prices. */
  async worth(fee: bigint, networkFee: bigint): Promise<Worth> {
    const [px, pp] = await Promise.all([
      lastPrice(this.chain, this.st, this.me, this.st.assets.xlm!.sac),
      lastPrice(this.chain, this.st, this.me, this.st.assets.pusd!.sac),
    ]);
    if (!px || !pp) throw new Error("the demo oracle has no XLM or PUSD price");
    return rescueWorth(fee, networkFee, BigInt(px.price), BigInt(pp.price));
  }

  /** Quote, build the delegated-auth rescue, check it pays, submit. Throws
   *  NotWorthIt when it does not pay, otherwise with named errors. */
  async rescue(name: string, account: string, auth: AuthArg): Promise<RescueResult> {
    const { print } = this.chain;
    const guard = this.st.contracts.guard!;
    const keeperBefore = await this.pusdBalance(this.me);
    const xlmBefore = await this.read<bigint>(this.st.assets.xlm!.sac, "balance", [sv.addr(this.me)]);
    const prepared = await this.prepare(account, auth);
    const est = Keeper.estimatedNetworkFee(prepared);
    const w = await this.worth(prepared.fee, est);
    const econ = `fee ${fmt7(prepared.fee)} PUSD ($${fmt7(w.feeUsd)}) vs 1.5 x network fee ${fmt7(est)} XLM ($${fmt7(w.costUsd)} each)`;
    if (!w.worth) throw new NotWorthIt(w, econ);
    this.chain.log(`  worth it: ${econ}`);
    const { hash, report, networkFee } = await this.submit(name, prepared);
    const keeperAfter = await this.pusdBalance(this.me);
    const xlmAfter = await this.read<bigint>(this.st.assets.xlm!.sac, "balance", [sv.addr(this.me)]);
    const hfNow = await this.read<bigint>(guard, "health", [sv.addr(account)]);
    print(`  before: HF ${fmt7(report.hf_before)}  keeper PUSD ${fmt7(keeperBefore)}`);
    print(
      `  after:  HF ${fmt7(report.hf_after)} (live ${fmt7(hfNow)})  repaid ${fmt7(report.repaid)} PUSD  ` +
        `fee ${fmt7(report.fee)} PUSD (${report.fee_bps} bps)  keeper PUSD ${fmt7(keeperAfter)} ` +
        `(+${fmt7(keeperAfter - keeperBefore)}), keeper XLM ${fmt7(xlmAfter - xlmBefore)} (network fee ${fmt7(networkFee)})`,
    );
    print(`  tx ${hash}  ${txLink(this.chain, hash)}`);
    return { hash, report, keeperDelta: keeperAfter - keeperBefore, networkFee, keeperPusdAfter: keeperAfter };
  }

  /** Sends a prepared rescue and waits for it. Throws with named errors. */
  async submit(name: string, p: Prepared): Promise<Submitted> {
    let sent;
    try {
      sent = await sendAndPoll(this.chain, p.ready, `rescue ${name}`);
    } catch (e) {
      if (e instanceof TxFailed) {
        const msgs = hostMessages(e.events).map((m) => `\n    host: ${m}`).join("");
        const named = this.namer.fromEvents(e.events);
        throw new RescueTxFailed(`${e.message}: ${fmtErrors(named)}${msgs}`, e.onChain, named);
      }
      throw e;
    }
    return { hash: sent.hash, report: scValToNative(sent.ret!) as Report, networkFee: BigInt(sent.feeCharged) };
  }

  private simFailure(what: string, sim: rpc.Api.SimulateTransactionErrorResponse): Error {
    const events = sim.events ?? [];
    const named = [...this.namer.fromEvents(events), ...this.namer.fromText(sim.error)];
    const msgs = hostMessages(events).map((m) => `\n    host: ${m}`).join("");
    return new Error(`${what} failed: ${firstLine(sim.error)}: ${fmtErrors(named)}${msgs}`);
  }
}

function firstLine(s: string): string {
  return s.split("\n").find((l) => l.trim())?.trim() ?? s;
}

function describe(inv: xdr.SorobanAuthorizedInvocation): string {
  const f = inv.function;
  let head: string = f.type;
  if (f.type === "sorobanAuthorizedFunctionTypeContractFn") {
    const a = f.value;
    const args = a.args.map((v) => short(scValToNative(v)));
    head = `${Address.fromScAddress(a.contractAddress).toString().slice(0, 6)}.${a.functionName.toString()}(${args.join(", ")})`;
  }
  const subs = inv.subInvocations.map(describe);
  return subs.length ? `${head} -> [${subs.join("; ")}]` : head;
}

function short(v: unknown): string {
  if (typeof v === "string" && /^[CG][A-Z2-7]{55}$/.test(v)) return v.slice(0, 6);
  if (typeof v === "bigint") return fmt7(v);
  if (Array.isArray(v)) return `[${v.map(short).join(", ")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${k}: ${short(x)}`).join(", ")}}`;
  return String(v);
}
