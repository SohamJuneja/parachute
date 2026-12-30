// One keeper run: discover protected accounts, health-check them, rescue the
// ones under their trigger. The same run serves the CLI keeper
// (keeper/src/keeper.ts, npm run keeper) and the public keeper Worker
// (keeper-worker/src/index.ts); the rescue itself is Keeper.prepare and
// Keeper.submit (rescuer.ts).
//
// Discovery. guard.register writes Key::Account(account) to the guard's
// persistent storage and emits no event (contracts/guard/src/lib.rs, register),
// so registrations are found from candidates:
//   - every address in a topic of a pool event (a protected account must
//     supply and borrow in the pool first), and the account topic of the
//     guard's "rescue" events (RescueEvent, contracts/guard/src/lib.rs);
//   - then the guard's Key::Account entry of each candidate, read in batches
//     of up to 200 keys with getLedgerEntries
//     (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgerEntries).
//     A found entry is the account's AccountConfig {trigger, target, cap}.
//   - then the account's own code: an account is watched only when its
//     instance runs our account wasm (deployments/testnet.json wasm.account),
//     or a known OpenZeppelin smart-account wasm (wasm.oz_account) and the guard
//     pair's Parachute policy reports the account's two rules (oz.ts). The
//     guard lets any contract register itself, so a stranger could register
//     contracts of their own to make keepers pay their rent (ttl.ts) and
//     simulate their code; anything else is ignored and logged once. An OZ
//     account without the policy's rules is logged once and read again at
//     most once a day (OZ_RECHECK_MS), in case its owner installs them later.
// The event scan starts at the guard's deploy ledger: the guard writes its
// instance storage only in __constructor, so the instance entry's
// lastModifiedLedgerSeq is that ledger.

import { Account, Address, BASE_FEE, Contract, Keypair, Networks, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { type Chain, fmt7, makeChain, NeedsRestore, sv } from "./chain.ts";
import { type Dependencies, instanceWasm, ozRuleCheck, ozStateHasBothRules, registrationKey } from "./ttl.ts";
import { type Deployment, mergeDeployment, type StaticDeployment } from "./deployment.ts";
import { describeError, ErrorNamer, fmtErrors } from "./errors.ts";
import { NotWorthIt } from "./economics.ts";
import { lockStatus } from "./oracle-lock.ts";
import { Keeper, type Prepared, RescueTxFailed } from "./rescuer.ts";
import { type AccountAuth, accountType, NotProtected, type OzRules, ozWasms, policyOf } from "./oz.ts";
import {
  addCandidates,
  adopt,
  applyRegistrations,
  pausedSkipClear,
  pausedSkipDue,
  pushRecent,
  recordRescue,
  STATE_KEY,
  type State,
  type Check,
  totals,
  HEALTH_CHECKS_PER_RUN,
  healthPick,
  markChecked,
  infraAddresses,
  lockDeferral,
  logOnce,
  OZ_RECHECK_MS,
  scanDone,
} from "./keeper-state.ts";

/** The subset of Workers KV this code uses. */
export type KV = {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
};

export type Options = {
  /** Subrequests one run may make (Workers Free: 50 per invocation, Paid: 10,000). */
  subrequestBudget: number;
  /** Minimum seconds between state writes when nothing new happened (Workers KV Free: 1,000 writes a day). */
  writeMinIntervalS: number;
  log: (m: string) => void;
  /** Most health checks in one run (healthPick), within the subrequest budget. Default HEALTH_CHECKS_PER_RUN (300). */
  healthChecksPerRun?: number;
  /** Leave due loans to the demo oracle's lock holder (lockDeferral). Default true; only meaningful for the demo pool. */
  deferToLock?: boolean;
  /** Most OZ accounts whose policy is read in one run (default OZ_POLICY_READS_PER_RUN). */
  ozReadsPerRun?: number;
  /** For tests: the chain, the JSON-RPC calls runOnce makes itself (getHealth, getLedgerEntries, getEvents) and the clock. */
  chain?: Chain;
  rpc?: (method: string, params: unknown) => Promise<unknown>;
  now?: () => number;
};

/**
 * One pool a keeper watches, seen as "the" deployment: its pool, guard,
 * rescue delegate, oracle, collateral and debt asset in the places
 * Keeper and runOnce read them (the same view scripts/drill-blend-pool.ts
 * builds for its rescue).
 */
export type PoolView = { name: string; st: Deployment; deferToLock: boolean };

/** The demo pool, and Blend's own TestnetV2 pool when deployments/testnet.json has its guard (blendTestnetPool). */
export function poolViews(st0: StaticDeployment | Deployment): PoolView[] {
  const st: Deployment = "users" in st0 ? st0 : mergeDeployment(st0);
  const out: PoolView[] = [{ name: "demo pool", st, deferToLock: true }];
  const b = st.blendTestnetPool;
  if (b) {
    out.push({
      name: "Blend TestnetV2",
      // Its oracle is Script3's mock SEP-40 (admin-set prices, no lock): our demo runs never move it.
      deferToLock: false,
      st: {
        ...st,
        contracts: { ...st.contracts, pool: b.pool, guard: b.guard, rescue_delegate: b.rescue_delegate, demo_oracle: b.oracle, migrator: b.migrator ?? "", oz_policy: b.oz_policy ?? "" },
        assets: { ...st.assets, xlm: { code: "XLM", sac: b.assets.XLM }, pusd: { code: "USDC", issuer: b.usdcIssuer, sac: b.assets.USDC } },
      },
    });
  }
  return out;
}

/**
 * Runs `one` for each item in order. An item that throws goes to `failed` and
 * the next item still runs; `one` returns false to stop early (the subrequest
 * budget ran out).
 */
export async function eachIsolated<T>(items: T[], one: (x: T) => Promise<boolean | void>, failed: (x: T, e: unknown) => void): Promise<void> {
  for (const x of items) {
    try {
      if ((await one(x)) === false) return;
    } catch (e) {
      failed(x, e);
    }
  }
}

/** runOnce for every pool view, one after the other, each with its own state (`state:<guard>`). */
export async function runAll(views: PoolView[], kv: KV, secret: string, o: Options): Promise<{ view: PoolView; state: State }[]> {
  const out: { view: PoolView; state: State }[] = [];
  for (const view of views) {
    const log = (m: string) => o.log(`[${view.name}] ${m}`);
    out.push({ view, state: await runOnce(view.st, kv, secret, { ...o, log, deferToLock: view.deferToLock }, `${STATE_KEY}:${view.st.contracts.guard}`) });
  }
  return out;
}

/**
 * Every ledger entry a keeper watching these pools depends on, for the TTL
 * maintenance (ttl.ts maintainTtl): for each pool its guard, rescue delegate,
 * pool, oracle and the two asset SACs, the demo pool's backstop and PBLND SAC,
 * and each watched account (its instance and its registration with the guard).
 * Code entries are found from the instances by dependencyEntries.
 */
export function ttlDependencies(runs: { view: PoolView; state?: State }[]): Dependencies {
  const contracts: Dependencies["contracts"] = [];
  const registrations: Dependencies["registrations"] = [];
  const ozAccounts: NonNullable<Dependencies["ozAccounts"]> = [];
  const accountWasm = runs[0]?.view.st.wasm.account;
  if (!accountWasm) throw new Error("deployments/testnet.json has no wasm.account");
  for (const { view, state } of runs) {
    if (view.st.wasm.account !== accountWasm) throw new Error(`${view.name}: account wasm ${view.st.wasm.account} differs from ${accountWasm}`);
    const { contracts: k, assets: a } = view.st;
    const add = (label: string, id: string | undefined) => id && contracts.push({ label: `${view.name} ${label}`, id });
    add("guard", k.guard);
    add("rescue_delegate", k.rescue_delegate);
    add("migrator", k.migrator);
    add("oz_policy", k.oz_policy);
    add("pool", k.pool);
    add("oracle", k.demo_oracle);
    add(`${a.xlm?.code ?? "collateral"} SAC`, a.xlm?.sac);
    add(`${a.pusd?.code ?? "debt"} SAC`, a.pusd?.sac);
    if (view.deferToLock) {
      add("backstop", k.backstop);
      add(`${a.pblnd?.code ?? "PBLND"} SAC`, a.pblnd?.sac);
    }
    for (const account of Object.keys(state?.accounts ?? {})) registrations.push({ guard: k.guard!, account });
    const policy = policyOf(view.st);
    for (const [account, rules] of Object.entries(state?.ozRules ?? {})) {
      if (policy && state?.accounts[account]) ozAccounts.push({ account, policy, rules, pool: k.pool!, debt: a.pusd!.sac });
    }
  }
  return { contracts, registrations, accountWasm, ozWasm: [...ozWasms(runs[0]!.view.st)], ozAccounts };
}

/** What makes a registered address an account this keeper watches (oz.ts). */
export type AccountFilter = {
  /** our account wasm (deployments/testnet.json wasm.account) */
  accountWasm: string;
  /** the OpenZeppelin smart-account wasm hashes the keepers accept (wasm.oz_account) */
  ozWasm?: ReadonlySet<string>;
  /** the guard pair's Parachute policy: rules(account), undefined when it reports none. Absent: the pair has no policy. */
  ozRules?: (account: string) => Promise<OzRules | undefined>;
  /** what else an OZ account with rules must pass (ttl.ts ozRuleCheck): the reason it fails, undefined when it passes */
  ozCheck?: (account: string, rules: OzRules) => Promise<string | undefined>;
  /** most OZ accounts whose policy is read in this call (default no limit); the rest wait, never-read ones first */
  ozReads?: number;
  /**
   * When more OZ accounts wait than ozReads allows: which of them have the policy's
   * Key::Account entry with both rules set (what rules(account) needs), read in
   * batches, so those are read first. Takes its own subrequests; a spent budget
   * leaves the order as it is.
   */
  ozInstalled?: (accounts: string[]) => Promise<Set<string>>;
  /** ms, for OZ_RECHECK_MS (default Date.now()) */
  now?: number;
};

/** The subrequest budget of a run is spent (Budget.take). */
export class BudgetSpent extends Error {}

/**
 * The registrations in `found` this keeper watches: an account whose instance
 * runs our account wasm, or a known OZ smart-account wasm with the Parachute
 * policy's two rules (kept in s.ozRules) that pass `ozCheck`. Each address's
 * executable is read once (getLedgerEntries on its instance, batches of
 * LEDGER_KEYS_PER_CALL, `take` once per call) and kept in s.wasm, so an
 * address running anything else is logged once and dropped from the watch
 * list and the candidates. An OZ account not yet accepted has its policy read
 * only within `ozReads` (never-read accounts first, then the longest unread),
 * and is then read again at most once every OZ_RECHECK_MS; without the rules
 * it is logged once and kept as a candidate. A policy read that fails leaves
 * it for the next run; a spent budget (BudgetSpent from `take`) ends the
 * reads, not the run. An address whose instance the RPC does not return is
 * left out this run and read again next run.
 */
export async function ourRegistrations<T>(
  chain: Pick<Chain, "server">,
  s: State,
  found: Record<string, T>,
  filter: string | AccountFilter,
  log: (m: string) => void,
  take: (n?: number) => void = () => {},
): Promise<Record<string, T>> {
  const f: AccountFilter = typeof filter === "string" ? { accountWasm: filter } : filter;
  const oz = f.ozWasm ?? new Set<string>();
  const now = f.now ?? Date.now();
  const known = (s.wasm ??= {});
  const unread = Object.keys(found).filter((a) => !(a in known));
  for (let i = 0; i < unread.length; i += LEDGER_KEYS_PER_CALL) {
    take();
    const batch = unread.slice(i, i + LEDGER_KEYS_PER_CALL);
    const got = await instanceWasm(chain as Chain, batch);
    for (const a of batch) {
      if (!got.has(a)) continue;
      const hash = got.get(a)!;
      known[a] = hash;
      if (accountType(hash, f.accountWasm, oz) === "unknown") {
        log(`ignoring registered account ${a}: it runs ${hash ? `wasm ${hash.slice(0, 8)}` : "a built-in executable"}, not our account wasm ${f.accountWasm.slice(0, 8)} nor a known OpenZeppelin smart-account wasm`);
      }
    }
  }
  const out: Record<string, T> = {};
  const pending: string[] = [];
  for (const [a, v] of Object.entries(found)) {
    if (!(a in known)) continue;
    const type = accountType(known[a], f.accountWasm, oz);
    if (type === "parachute") {
      out[a] = v;
      continue;
    }
    if (type === "unknown") {
      delete s.accounts[a];
      delete s.candidates[a];
      continue;
    }
    // A known OZ smart-account wasm: watched only with the Parachute policy's rules.
    if (s.ozRules?.[a]) {
      out[a] = v;
      continue;
    }
    delete s.accounts[a];
    if (!f.ozRules) {
      if (logOnce(s, a, "oz: no policy")) log(`not watching ${a}: it runs a known OpenZeppelin smart-account wasm, but this guard pair has no Parachute policy`);
      continue;
    }
    const last = s.ozChecked?.[a];
    if (last !== undefined && now - last < OZ_RECHECK_MS) continue;
    pending.push(a);
  }
  let installed = new Set<string>();
  if (f.ozInstalled && f.ozReads !== undefined && f.ozReads > 0 && pending.length > f.ozReads) {
    try {
      installed = await f.ozInstalled(pending);
    } catch (e) {
      if (!(e instanceof BudgetSpent)) log(`reading which OpenZeppelin smart accounts have the Parachute policy installed failed: ${describeError(e)}`);
    }
  }
  // Both rules installed first (real accounts before fakes with none or one), then never read, then the longest unread.
  const rank = (a: string) => (installed.has(a) ? 0 : 1);
  pending.sort((x, y) => rank(x) - rank(y) || (s.ozChecked?.[x] ?? -1) - (s.ozChecked?.[y] ?? -1));
  for (const a of pending.slice(0, f.ozReads ?? pending.length)) {
    let rules: OzRules | undefined;
    let why: string | undefined;
    try {
      take(2); // read(): getAccount and a simulation
      rules = await f.ozRules!(a);
      if (rules && f.ozCheck) {
        take(2); // two getLedgerEntries
        why = await f.ozCheck(a, rules);
      }
    } catch (e) {
      if (e instanceof BudgetSpent) break;
      log(`OpenZeppelin smart account ${a}: reading the Parachute policy failed, trying again next run: ${describeError(e)}`);
      continue;
    }
    if (rules && !why) {
      s.ozRules = { ...s.ozRules, [a]: rules };
      if (s.ozChecked) delete s.ozChecked[a];
      log(`watching OpenZeppelin smart account ${a}: Parachute policy rules ${rules.pool} (pool) and ${rules.debt} (debt asset)`);
      out[a] = found[a]!;
      continue;
    }
    s.ozChecked = { ...s.ozChecked, [a]: now };
    const reason = why ?? "the Parachute policy reports no rules for it";
    if (logOnce(s, a, `oz: ${reason}`)) log(`not watching ${a}: it runs a known OpenZeppelin smart-account wasm, but ${reason} (read again at most once a day)`);
  }
  return out;
}

/**
 * Once per state: an address a keeper without OZ support saw registered,
 * found to run a known OZ wasm and dropped for good (from the watch list and
 * the candidates) becomes a candidate again, so discovery asks the policy
 * about it. Without this, a protected OZ account would come back only with a
 * new pool or guard event, and a price drop makes none. Returns how many.
 */
export function reviveOzCandidates(s: State, accountWasm: string, oz: ReadonlySet<string>, ledger: number): number {
  if (s.ozRevived || oz.size === 0) return 0;
  let n = 0;
  for (const [a, hash] of Object.entries(s.wasm ?? {})) {
    if (accountType(hash, accountWasm, oz) !== "oz" || s.accounts[a] || a in s.candidates || s.ozChecked?.[a] !== undefined) continue;
    s.candidates[a] = ledger;
    n++;
  }
  s.ozRevived = true;
  return n;
}

/**
 * When the guard pair's Parachute policy is not the one the saved OZ
 * acceptances were made under (a redeploy, or a state from a keeper that did
 * not record it), forgets them: each accepted account goes back to the
 * candidates and is read again against the current policy. Returns how many,
 * or undefined when the policy is unchanged.
 */
export function ozPolicyChanged(s: State, policy: string | undefined, ledger: number): number | undefined {
  if (s.ozPolicy === policy) return undefined;
  const had = Object.keys(s.ozRules ?? {});
  for (const a of had) {
    delete s.accounts[a];
    s.candidates[a] = Math.max(s.candidates[a] ?? 0, ledger);
  }
  s.ozRules = {};
  s.ozChecked = {};
  s.ozBackoff = {};
  if (policy) s.ozPolicy = policy;
  else delete s.ozPolicy;
  return had.length;
}

/** How the keeper authorizes `a`'s side of a rescue, from what discovery found; undefined for an address of no type it can rescue. */
export function authFor(s: Pick<State, "wasm" | "ozRules">, a: string, accountWasm: string, delegate: string, policy: string | undefined, oz: ReadonlySet<string>): AccountAuth | undefined {
  const type = accountType(s.wasm?.[a], accountWasm, oz);
  if (type === "parachute") return { type: "parachute", delegate };
  if (type === "oz" && policy && s.ozRules?.[a]) return { type: "oz", policy };
  return undefined;
}


const EVENT_PAGE = 1_000;
const MAX_EVENT_PAGES = 4;
const LEDGER_KEYS_PER_CALL = 200;
/** Subrequests held back for one rescue: paused read, quote, getAccount, 2 simulations, 2 prices, send, about 6 polls, status reads. */
const RESCUE_RESERVE = 16;
/** What an OZ account's rescue costs beyond ours: paused and rules are read() calls on the policy (getAccount and a simulation each, 3 more), and ozRuleCheck reads the ledger twice. */
const OZ_RESCUE_EXTRA = 5;
/** Most OZ accounts whose policy one run reads (each a read(), plus two getLedgerEntries when it has rules). */
export const OZ_POLICY_READS_PER_RUN = 8;
/** After an OZ rescue fails on chain: the first wait, doubled after each further failure, up to the max. */
export const OZ_BACKOFF_MS = 60 * 60 * 1000;
export const OZ_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
/**
 * Whether an OZ rescue that failed in the ledger says something about the account, so the keeper backs off: the
 * failing error came from the account itself, from a policy (the Parachute policy, or a contract the keeper does not
 * know, as a stranger's policy would be), or the failure carried no contract error at all. A refusal from one of the
 * deployment's own contracts (guard, pool, token) means the loan or the market moved between simulation and inclusion:
 * another keeper got there first (HfAboveTrigger 302), nothing was left to repay (NothingToRepay 305), or the price
 * moved (StalePrice 304, FeeAboveBound 316, RescueTooSmall 317, PostHfNotImproved 318, PostHfBelowTrigger 319).
 * ErrorNamer.fromEvents gives the originating error only, so a policy's refusal relayed by the guard still counts.
 */
export function blamesAccount(e: RescueTxFailed, account: string): boolean {
  if (e.errors.length === 0) return true;
  return e.errors.some((x) => x.contract === account || x.role === "unknown contract" || x.role === "OpenZeppelin smart account" || x.role.startsWith("oz_policy"));
}
/** Longest the keeper waits for the demo oracle's lock holder to rescue its own loan (lockDeferral). */
const LOCK_DEFER_MS = 30 * 60 * 1000;
/** Concurrent health simulations (Workers: 6 simultaneous outgoing connections). */
const CONCURRENCY = 6;

class Budget {
  used = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  take(n = 1): void {
    if (this.used + n > this.limit) throw new BudgetSpent(`subrequest budget of ${this.limit} reached`);
    this.used += n;
  }
  left(): number {
    return this.limit - this.used;
  }
}

type RawEvent = { contractId: string; ledger: number; txHash: string; topic: string[]; value: string; inSuccessfulContractCall?: boolean };

/** Plain JSON-RPC for the calls whose SDK parsing we do not need (cheaper in Worker CPU). */
async function rpcCall<T>(url: string, method: string, params: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.code} ${body.error.message}`);
  return body.result as T;
}

const accountKey = registrationKey;

function addressOf(b64: string): string | undefined {
  const v = xdr.ScVal.fromXDR(b64, "base64");
  return v.type === "scvAddress" ? Address.fromScAddress(v.address).toString() : undefined;
}

/** `st0`: deployments/testnet.json as built (the Worker) or with local state merged (the CLI, which names its own accounts in errors). */
export async function runOnce(st0: StaticDeployment | Deployment, kv: KV, secret: string, o: Options, stateKey: string = STATE_KEY): Promise<State> {
  const t0 = Date.now();
  const st: Deployment = "users" in st0 ? st0 : mergeDeployment(st0);
  const guard = st.contracts.guard!;
  const pool = st.contracts.pool!;
  const delegate = st.contracts.rescue_delegate!;
  const rpcUrl = st.network.rpc;
  const kp = Keypair.fromSecret(secret);
  const me = kp.publicKey();
  const budget = new Budget(o.subrequestBudget);
  const explorer = st.network.passphrase === Networks.TESTNET ? "https://stellar.expert/explorer/testnet" : "https://stellar.expert/explorer/public";
  const chain = o.chain ?? makeChain({ rpcUrl, passphrase: st.network.passphrase, explorer, log: o.log, print: o.log, warn: (m) => o.log(`retrying: ${m}`) });
  const call = <T>(method: string, params: unknown): Promise<T> => (o.rpc ? (o.rpc(method, params) as Promise<T>) : rpcCall<T>(rpcUrl, method, params));
  const now = (): number => o.now?.() ?? Date.now();
  const namer = new ErrorNamer(st);

  budget.take(); // KV read
  const s = adopt(await kv.get(stateKey, "json"), { guard, keeper: me, pool, network: st.network.passphrase });
  const before = { accounts: Object.keys(s.accounts).length, rescues: Object.keys(s.rescues).length };
  let changed = false;
  let latestLedger = 0;
  const checks: Check[] = [];
  let checked = 0;
  let below = 0;

  try {
    // ---------- discovery: events ----------
    if (!s.scan.cursor && s.scan.startLedger === null) {
      budget.take(2);
      const [health, inst] = await Promise.all([
        call<{ latestLedger: number; oldestLedger: number }>("getHealth", {}),
        call<{ entries: { lastModifiedLedgerSeq: number }[] }>("getLedgerEntries", { keys: [new Contract(guard).getFootprint().toXDR("base64")] }),
      ]);
      const deployed = inst.entries[0]?.lastModifiedLedgerSeq;
      if (deployed === undefined) throw new Error(`guard ${guard} not found on ${rpcUrl}`);
      s.scan.startLedger = Math.max(deployed, health.oldestLedger);
      o.log(`first run: scanning pool and guard events from ledger ${s.scan.startLedger} (guard deployed at ${deployed})`);
    }
    const accountWasm = st.wasm.account;
    if (!accountWasm) throw new Error("deployments/testnet.json has no wasm.account");
    const oz = ozWasms(st);
    const policy = policyOf(st);
    const exclude = infraAddresses(st, me);
    for (const [a, hash] of Object.entries(s.wasm ?? {})) if (accountType(hash, accountWasm, oz) === "unknown") exclude.add(a);
    const filters = [{ type: "contract", contractIds: [pool, guard] }];
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      budget.take();
      const params = s.scan.cursor
        ? { filters, pagination: { cursor: s.scan.cursor, limit: EVENT_PAGE } }
        : { startLedger: s.scan.startLedger, filters, pagination: { limit: EVENT_PAGE } };
      const r = await call<{ events: RawEvent[]; cursor: string; latestLedger: number }>("getEvents", params);
      latestLedger = r.latestLedger;
      for (const e of r.events) {
        if (e.inSuccessfulContractCall === false) continue;
        if (e.contractId === guard) {
          // RescueEvent: topics ["rescue", account, keeper]; data {amount, fee, hf_before, hf_after, auction_cancelled}.
          const [name, acct, keeper] = e.topic;
          const sym = name ? xdr.ScVal.fromXDR(name, "base64") : undefined;
          if (!sym || sym.type !== "scvSymbol" || sym.sym.toString() !== "rescue" || !acct || !keeper) continue;
          const account = addressOf(acct);
          if (account) addCandidates(s, [account], e.ledger, exclude);
          // Anyone's rescue of it: what made its last rescue fail is gone, or it was never the account.
          if (account && s.ozBackoff?.[account]) {
            delete s.ozBackoff[account];
            changed = true;
          }
          if (account && addressOf(keeper) === me) {
            const d = scValToNative(xdr.ScVal.fromXDR(e.value, "base64")) as Record<string, bigint | boolean>;
            changed =
              recordRescue(s, {
                hash: e.txHash,
                account,
                amount: String(d.amount),
                fee: String(d.fee),
                hfBefore: String(d.hf_before),
                hfAfter: String(d.hf_after),
                auctionCancelled: Boolean(d.auction_cancelled),
                ledger: e.ledger,
                at: new Date().toISOString(),
                source: "event",
              }) || changed;
          }
        } else {
          addCandidates(s, e.topic.map(addressOf).filter((a): a is string => !!a), e.ledger, exclude);
        }
      }
      const moved = r.cursor !== s.scan.cursor;
      s.scan.cursor = r.cursor;
      // A page scans a bounded ledger window; an empty page can be a quiet window, not the tip.
      if (scanDone({ moved, events: r.events.length, pageSize: EVENT_PAGE, cursor: r.cursor, latestLedger: r.latestLedger })) break;
    }

    // ---------- discovery: registrations ----------
    const dropped = ozPolicyChanged(s, policy, latestLedger);
    if (dropped !== undefined) {
      changed = true;
      if (dropped) o.log(`the guard pair's Parachute policy is now ${policy ?? "none"}: ${dropped} OpenZeppelin smart account(s) accepted under the old one are candidates again`);
    }
    const revived = reviveOzCandidates(s, accountWasm, oz, latestLedger);
    if (revived) {
      changed = true;
      o.log(`${revived} OpenZeppelin smart account(s) that a keeper without OZ support had dropped are candidates again`);
    }
    const toCheck = [...new Set([...Object.keys(s.accounts), ...Object.keys(s.candidates)])];
    const found: Record<string, { trigger: string; target: string; cap: string }> = {};
    for (let i = 0; i < toCheck.length; i += LEDGER_KEYS_PER_CALL) {
      budget.take();
      const batch = toCheck.slice(i, i + LEDGER_KEYS_PER_CALL);
      const res = await chain.server.getLedgerEntries(...batch.map((a) => accountKey(guard, a)));
      for (const e of res.entries) {
        if (e.val.type !== "contractData") continue;
        const key = scValToNative(e.val.contractData.key) as [string, string];
        const cfg = scValToNative(e.val.contractData.val) as { trigger: bigint; target: bigint; cap: bigint };
        found[key[1]] = { trigger: String(cfg.trigger), target: String(cfg.target), cap: String(cfg.cap) };
      }
      latestLedger = Math.max(latestLedger, res.latestLedger);
    }
    const keeper = new Keeper(chain, st, kp);
    const ozRules = policy
      ? (a: string) => keeper.ozRules(a, policy).catch((e: unknown) => (e instanceof NotProtected ? undefined : Promise.reject(e)))
      : undefined;
    const ozCheck = policy
      ? async (a: string, rules: OzRules) => {
          const c = await ozRuleCheck(chain, { account: a, policy, rules, pool, debt: st.assets.pusd!.sac, ozWasm: oz });
          return c.ok ? undefined : c.reason;
        }
      : undefined;
    // The policy of an OZ account not yet accepted is read after the rescues
    // (see the end of this run), so a crowd of rule-less OZ candidates can never
    // hold up a due loan: here only accounts already accepted are kept.
    const ozInstalled = policy
      ? async (accounts: string[]) => {
          const out = new Set<string>();
          for (let i = 0; i < accounts.length; i += LEDGER_KEYS_PER_CALL) {
            budget.take();
            const batch = accounts.slice(i, i + LEDGER_KEYS_PER_CALL);
            const keys = new Map(batch.map((a) => [registrationKey(policy, a).toXDR("base64"), a]));
            const r = await chain.server.getLedgerEntries(...batch.map((a) => registrationKey(policy, a)));
            for (const e of r.entries) {
              // Both rules set, as rules(account) needs: an entry with one rule (or kept only for a pause) costs a stranger nothing.
              const a = keys.get(e.key.toXDR("base64"));
              if (a && ozStateHasBothRules(e.val)) out.add(a);
            }
          }
          return out;
        }
      : undefined;
    const filter: AccountFilter = { accountWasm, ozWasm: oz, ozRules, ozCheck, ozInstalled, now: now() };
    applyRegistrations(s, await ourRegistrations(chain, s, found, { ...filter, ozReads: 0 }, o.log, (n) => budget.take(n)), latestLedger);
    const watched = Object.keys(s.accounts).sort();
    if (watched.length !== before.accounts) changed = true;

    // ---------- keeper account ----------
    budget.take();
    let source: Account;
    try {
      source = await chain.server.getAccount(me);
    } catch (e) {
      throw new Error(`keeper account ${me} not found on ${rpcUrl}: fund it (testnet: friendbot). ${describeError(e)}`);
    }
    if (!s.trustline) {
      budget.take(3);
      await keeper.ensureTrustline();
      s.trustline = true;
      changed = true;
    }

    // ---------- health ----------
    const simRead = async <T>(contract: string, method: string, args: xdr.ScVal[]): Promise<T> => {
      budget.take();
      const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: st.network.passphrase })
        .addOperation(new Contract(contract).call(method, ...args))
        .setTimeout(60)
        .build();
      const sim = await chain.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        const named = [...namer.fromEvents(sim.events ?? []), ...namer.fromText(sim.error)];
        throw new Error(named.length ? fmtErrors(named) : sim.error.split("\n")[0]);
      }
      // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it first.
      if (rpc.Api.isSimulationRestore(sim)) throw new NeedsRestore(`${method}: needs a restore of archived entries (the daily TTL maintenance restores them)`);
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${method}: no result`);
      return scValToNative(sim.result.retval) as T;
    };
    const affordable = Math.max(0, budget.left() - RESCUE_RESERVE - 1);
    const pick = healthPick(s, watched, Math.min(affordable, o.healthChecksPerRun ?? HEALTH_CHECKS_PER_RUN));
    markChecked(s, pick, Date.now());
    const due: string[] = [];
    for (let i = 0; i < pick.length; i += CONCURRENCY) {
      await Promise.all(
        pick.slice(i, i + CONCURRENCY).map(async (a) => {
          const trigger = BigInt(s.accounts[a]!.trigger);
          try {
            const hf = await simRead<bigint>(guard, "health", [sv.addr(a)]);
            checks.push({ account: a, hf: hf.toString(), trigger: trigger.toString() });
            if (hf < trigger) due.push(a);
          } catch (e) {
            // e.g. NoDebt (303) once a loan is repaid, StalePrice (304) when the oracle is stale.
            checks.push({ account: a, hf: null, trigger: trigger.toString(), error: e instanceof Error ? e.message : String(e) });
          }
          checked++;
        }),
      );
    }
    below = due.length;
    o.log(`checked ${checked} of ${watched.length} watched accounts (${Object.keys(s.candidates).length} candidates); ${below} under the trigger`);

    // ---------- rescues ----------
    const skip = (a: string, reason: string) => {
      o.log(`${a.slice(0, 6)}...${a.slice(-4)}: skipped: ${reason}`);
      s.status.recentSkips = pushRecent(s.status.recentSkips, { at: new Date().toISOString(), account: a, reason });
      changed = true;
    };
    /** An account this keeper cannot rescue as it stands: skipped, logged once per reason, and never a failed run. */
    const skipOnce = (a: string, reason: string) => {
      if (logOnce(s, a, reason)) skip(a, reason);
    };
    let deferNow = new Set<string>();
    if (due.length && o.deferToLock !== false) {
      budget.take();
      const lock = await lockStatus(chain, st, me);
      const d = lockDeferral(s, due, !!lock && lock.holder !== me, Date.now(), LOCK_DEFER_MS);
      deferNow = new Set(d.defer);
      for (const a of d.first) {
        skip(a, `the demo oracle is locked by ${lock!.holder} (a scripted run that rescues its own loans): waiting for it, at most ${LOCK_DEFER_MS / 60_000} min`);
      }
    } else {
      lockDeferral(s, due, false, Date.now(), LOCK_DEFER_MS);
    }
    // One due account that cannot be rescued (a spent reserve, NothingToRepay
    // 305; the other keeper landing it first, HfAboveTrigger 302) must not hold
    // up the others: each is tried on its own, and a failure is logged and
    // makes the run report not ok (lastError) once every due account had its turn.
    const failed: string[] = [];
    await eachIsolated(
      due,
      async (a) => {
        if (deferNow.has(a)) return;
        const name = `${a.slice(0, 6)}...${a.slice(-4)}`;
        const auth = authFor(s, a, accountWasm, delegate, policy, oz);
        if (!auth) {
          skipOnce(a, `its code (${s.wasm?.[a] ? `wasm ${s.wasm[a]!.slice(0, 8)}` : "unknown"}) is neither our account wasm nor an OpenZeppelin smart account with the Parachute policy`);
          return;
        }
        const back = s.ozBackoff?.[a];
        if (auth.type === "oz" && back && now() < back.until) {
          skipOnce(a, `its last rescue failed on chain: waiting until ${new Date(back.until).toISOString()} (${back.ms / 3_600_000} h, doubling after each failure)`);
          return;
        }
        if (budget.left() < RESCUE_RESERVE + (auth.type === "oz" ? OZ_RESCUE_EXTRA : 0)) {
          o.log(`subrequest budget left ${budget.left()}: ${a} waits for the next run`);
          return false;
        }
        namer.addRescued(a, auth.type === "oz"); // so a prepare failure the account raises is named too (Keeper.prepare does it for its own namer)
        budget.take(auth.type === "oz" ? 2 : 1);
        if (await keeper.paused(a, auth)) {
          // Logged the first time and then at most once an hour per account.
          const how = auth.type === "oz" ? "in the Parachute policy" : "(AccountError::Paused, 103)";
          if (pausedSkipDue(s, a, Date.now())) skip(a, `the owner paused rescues ${how}; logged at most once an hour`);
          return;
        }
        if (pausedSkipClear(s, a)) changed = true;
        let p: Prepared;
        try {
          budget.take(auth.type === "oz" ? 5 + OZ_RESCUE_EXTRA - 1 : 5);
          p = await keeper.prepare(a, auth);
        } catch (e) {
          if (e instanceof NotProtected) {
            // Its owner removed the policy's rules: not watched any more; a candidate again, read at most once a day.
            skipOnce(a, e.message);
            delete s.accounts[a];
            if (s.ozRules) delete s.ozRules[a];
            s.ozChecked = { ...s.ozChecked, [a]: now() };
            s.candidates[a] = latestLedger;
            return;
          }
          throw new Error(`prepare ${name}: ${describeError(e, namer)}`);
        }
        // The one fee rule (economics.ts rescueWorth), as in Keeper.rescue.
        budget.take(2);
        const est = Keeper.estimatedNetworkFee(p);
        const w = await keeper.worth(p.fee, est);
        const econ = `fee ${fmt7(p.fee)} PUSD ($${fmt7(w.feeUsd)}) vs 1.5 x network fee ${fmt7(est)} XLM ($${fmt7(w.costUsd)} each)`;
        if (!w.worth) {
          skip(a, new NotWorthIt(w, econ).message.replace(/^skipped: /, ""));
          return;
        }
        o.log(`${name}: worth it: ${econ}`);
        budget.take(8);
        let r: Awaited<ReturnType<Keeper["submit"]>>;
        try {
          r = await keeper.submit(name, p);
        } catch (e) {
          if (auth.type === "oz" && e instanceof RescueTxFailed && e.onChain && blamesAccount(e, a)) {
            // It passed both simulations and still failed in the ledger, at the keeper's cost: an OZ account may carry
            // code that behaves differently there. Wait 1 h, then 2, 4, ... up to OZ_BACKOFF_MAX_MS. Not when the guard,
            // the pool or a token refused because the loan or the market moved (blamesAccount): that says nothing about the account.
            const ms = Math.min(OZ_BACKOFF_MAX_MS, s.ozBackoff?.[a] ? s.ozBackoff[a]!.ms * 2 : OZ_BACKOFF_MS);
            s.ozBackoff = { ...s.ozBackoff, [a]: { until: now() + ms, ms } };
            changed = true;
          }
          throw new Error(`submit ${name}: ${describeError(e, namer)}`);
        }
        if (s.ozBackoff?.[a]) delete s.ozBackoff[a];
        o.log(`${name}: rescued, HF ${fmt7(r.report.hf_before)} -> ${fmt7(r.report.hf_after)}, repaid ${fmt7(r.report.repaid)} of ${fmt7(p.amount)} sent, fee ${fmt7(r.report.fee)} PUSD, tx ${r.hash}`);
        recordRescue(s, {
          hash: r.hash,
          account: a,
          amount: p.amount.toString(),
          repaid: r.report.repaid.toString(),
          fee: r.report.fee.toString(),
          hfBefore: r.report.hf_before.toString(),
          hfAfter: r.report.hf_after.toString(),
          auctionCancelled: null,
          ledger: latestLedger,
          at: new Date().toISOString(),
          source: "submit",
        });
        changed = true;
      },
      (a, e) => {
        const message = e instanceof Error ? e.message : String(e);
        o.log(`${a.slice(0, 6)}...${a.slice(-4)}: rescue failed, going on with the other due accounts: ${message}`);
        failed.push(message);
      },
    );
    // ---------- discovery: OZ policy reads, after the rescues and capped ----------
    // Only OZ accounts not yet watched: nothing the rescues above dropped comes back here.
    const ozPending = Object.fromEntries(Object.entries(found).filter(([a]) => !s.accounts[a] && accountType(s.wasm?.[a], accountWasm, oz) === "oz"));
    if (ozRules && Object.keys(ozPending).length) {
      const was = JSON.stringify(s);
      try {
        const added = await ourRegistrations(chain, s, ozPending, { ...filter, ozReads: o.ozReadsPerRun ?? OZ_POLICY_READS_PER_RUN }, o.log, (n) => budget.take(n));
        applyRegistrations(s, added, latestLedger);
      } catch (e) {
        if (!(e instanceof BudgetSpent)) throw e;
      }
      if (JSON.stringify(s) !== was) changed = true;
    }
    if (failed.length) throw new Error(failed.length === 1 ? failed[0]! : `${failed.length} rescues failed: ${failed.join(" | ")}`);
    s.status.lastRunOk = true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    o.log(`run failed: ${message}`);
    s.status.lastRunOk = false;
    s.status.lastError = { at: new Date().toISOString(), message: message.slice(0, 500) };
    changed = true;
  }

  // ---------- status ----------
  const t = totals(s);
  const prevChecks = new Map(s.status.accounts.map((c) => [c.account, c]));
  for (const c of checks) prevChecks.set(c.account, c);
  s.status = {
    ...s.status,
    lastRun: new Date().toISOString(),
    durationMs: Date.now() - t0,
    scanLedger: latestLedger || s.status.scanLedger,
    watched: Object.keys(s.accounts).length,
    checked,
    candidates: Object.keys(s.candidates).length,
    belowTrigger: below,
    rescuesDone: t.rescuesDone,
    feesEarned: t.feesEarned.toString(),
    repaid: t.repaid.toString(),
    amountSentEventsOnly: t.sentOnly.toString(),
    lastRescue: t.lastRescue,
    accounts: Object.keys(s.accounts)
      .sort()
      .map((a) => prevChecks.get(a))
      .filter((c): c is Check => !!c),
  };
  if (t.rescuesDone !== before.rescues) changed = true;
  const age = s.writtenAt ? (Date.now() - Date.parse(s.writtenAt)) / 1000 : Infinity;
  if (changed || age >= o.writeMinIntervalS) {
    s.writtenAt = new Date().toISOString();
    await kv.put(stateKey, JSON.stringify(s));
    o.log(`state written (${budget.used + 1} subrequests this run)`);
  } else {
    o.log(`state not written: last write ${age.toFixed(0)} s ago, under ${o.writeMinIntervalS} s (${budget.used} subrequests this run)`);
  }
  return s;
}
