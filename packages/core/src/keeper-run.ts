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
//   - then the account's own code: only an account whose instance runs our
//     account wasm (deployments/testnet.json wasm.account) is watched. The
//     guard lets any contract register itself, so a stranger could register
//     contracts of their own to make keepers pay their rent (ttl.ts) and
//     simulate their code; anything else is ignored and logged once.
// The event scan starts at the guard's deploy ledger: the guard writes its
// instance storage only in __constructor, so the instance entry's
// lastModifiedLedgerSeq is that ledger.

import { Account, Address, BASE_FEE, Contract, Keypair, Networks, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { type Chain, fmt7, makeChain, NeedsRestore, sv } from "./chain.ts";
import { type Dependencies, instanceWasm, registrationKey } from "./ttl.ts";
import { type Deployment, mergeDeployment, type StaticDeployment } from "./deployment.ts";
import { describeError, ErrorNamer, fmtErrors } from "./errors.ts";
import { NotWorthIt } from "./economics.ts";
import { lockStatus } from "./oracle-lock.ts";
import { Keeper, type Prepared } from "./rescuer.ts";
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
        contracts: { ...st.contracts, pool: b.pool, guard: b.guard, rescue_delegate: b.rescue_delegate, demo_oracle: b.oracle, migrator: b.migrator ?? "" },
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
  const accountWasm = runs[0]?.view.st.wasm.account;
  if (!accountWasm) throw new Error("deployments/testnet.json has no wasm.account");
  for (const { view, state } of runs) {
    if (view.st.wasm.account !== accountWasm) throw new Error(`${view.name}: account wasm ${view.st.wasm.account} differs from ${accountWasm}`);
    const { contracts: k, assets: a } = view.st;
    const add = (label: string, id: string | undefined) => id && contracts.push({ label: `${view.name} ${label}`, id });
    add("guard", k.guard);
    add("rescue_delegate", k.rescue_delegate);
    add("migrator", k.migrator);
    add("pool", k.pool);
    add("oracle", k.demo_oracle);
    add(`${a.xlm?.code ?? "collateral"} SAC`, a.xlm?.sac);
    add(`${a.pusd?.code ?? "debt"} SAC`, a.pusd?.sac);
    if (view.deferToLock) {
      add("backstop", k.backstop);
      add(`${a.pblnd?.code ?? "PBLND"} SAC`, a.pblnd?.sac);
    }
    for (const account of Object.keys(state?.accounts ?? {})) registrations.push({ guard: k.guard!, account });
  }
  return { contracts, registrations, accountWasm };
}

/**
 * The registrations in `found` whose account runs our account wasm. Each
 * address's executable is read once (getLedgerEntries on its instance,
 * batches of LEDGER_KEYS_PER_CALL, `take` once per call) and kept in
 * s.wasm, so an address is logged once when it is found to run anything else,
 * and dropped from the watch list and the candidates. An address whose
 * instance the RPC does not return is left out this run and read again next run.
 */
export async function ourRegistrations<T>(
  chain: Pick<Chain, "server">,
  s: State,
  found: Record<string, T>,
  accountWasm: string,
  log: (m: string) => void,
  take: () => void = () => {},
): Promise<Record<string, T>> {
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
      if (hash !== accountWasm) {
        log(`ignoring registered account ${a}: it runs ${hash ? `wasm ${hash.slice(0, 8)}` : "a built-in executable"}, not our account wasm ${accountWasm.slice(0, 8)}`);
      }
    }
  }
  const out: Record<string, T> = {};
  for (const [a, v] of Object.entries(found)) {
    if (known[a] === accountWasm) out[a] = v;
    else if (a in known) {
      delete s.accounts[a];
      delete s.candidates[a];
    }
  }
  return out;
}

const EVENT_PAGE = 1_000;
const MAX_EVENT_PAGES = 4;
const LEDGER_KEYS_PER_CALL = 200;
/** Subrequests held back for one rescue: paused read, quote, getAccount, 2 simulations, 2 prices, send, about 6 polls, status reads. */
const RESCUE_RESERVE = 16;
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
    if (this.used + n > this.limit) throw new Error(`subrequest budget of ${this.limit} reached`);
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
  const chain = makeChain({ rpcUrl, passphrase: st.network.passphrase, explorer, log: o.log, print: o.log, warn: (m) => o.log(`retrying: ${m}`) });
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
        rpcCall<{ latestLedger: number; oldestLedger: number }>(rpcUrl, "getHealth", {}),
        rpcCall<{ entries: { lastModifiedLedgerSeq: number }[] }>(rpcUrl, "getLedgerEntries", { keys: [new Contract(guard).getFootprint().toXDR("base64")] }),
      ]);
      const deployed = inst.entries[0]?.lastModifiedLedgerSeq;
      if (deployed === undefined) throw new Error(`guard ${guard} not found on ${rpcUrl}`);
      s.scan.startLedger = Math.max(deployed, health.oldestLedger);
      o.log(`first run: scanning pool and guard events from ledger ${s.scan.startLedger} (guard deployed at ${deployed})`);
    }
    const accountWasm = st.wasm.account;
    if (!accountWasm) throw new Error("deployments/testnet.json has no wasm.account");
    const exclude = infraAddresses(st, me);
    for (const [a, hash] of Object.entries(s.wasm ?? {})) if (hash !== accountWasm) exclude.add(a);
    const filters = [{ type: "contract", contractIds: [pool, guard] }];
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      budget.take();
      const params = s.scan.cursor
        ? { filters, pagination: { cursor: s.scan.cursor, limit: EVENT_PAGE } }
        : { startLedger: s.scan.startLedger, filters, pagination: { limit: EVENT_PAGE } };
      const r = await rpcCall<{ events: RawEvent[]; cursor: string; latestLedger: number }>(rpcUrl, "getEvents", params);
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
    applyRegistrations(s, await ourRegistrations(chain, s, found, accountWasm, o.log, () => budget.take()), latestLedger);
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
    const keeper = new Keeper(chain, st, kp);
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
        if (budget.left() < RESCUE_RESERVE) {
          o.log(`subrequest budget left ${budget.left()}: ${a} waits for the next run`);
          return false;
        }
        const name = `${a.slice(0, 6)}...${a.slice(-4)}`;
        budget.take();
        if (await keeper.paused(a)) {
          // Logged the first time and then at most once an hour per account.
          if (pausedSkipDue(s, a, Date.now())) skip(a, "the owner paused rescues (AccountError::Paused, 103); logged at most once an hour");
          return;
        }
        if (pausedSkipClear(s, a)) changed = true;
        let p: Prepared;
        try {
          budget.take(5);
          p = await keeper.prepare(a, delegate);
        } catch (e) {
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
          throw new Error(`submit ${name}: ${describeError(e, namer)}`);
        }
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
