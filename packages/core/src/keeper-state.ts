// The keeper's memory, one JSON value under one KV key.
//
// RPC keeps only about 7 days of events (ledgerRetentionWindow 120,960
// ledgers on testnet's getHealth), so accounts found once are kept here.
// KV is eventually consistent: "changes may take up to 60 seconds or more to be
// visible in other global network locations"
// (https://developers.cloudflare.com/kv/concepts/how-kv-works/).
// Everything here is therefore a cache of chain facts that a later run can
// rebuild: a stale read only makes the next run rescan a few ledgers, and
// records are keyed by tx hash so a rescan never counts a rescue twice.

import { type Deployment, STATIC_ACCOUNTS, STATIC_CONTRACTS } from "./deployment.ts";

export const STATE_KEY = "state";
export const STATE_VERSION = 1;

/** Candidates not seen registered are dropped this many ledgers after they were last seen (about 1 day at 5 s). */
export const CANDIDATE_KEEP_LEDGERS = 17_280;
/** Recent skips and per-account checks kept in the status record. */
export const RECENT = 5;

export type AccountCfg = { trigger: string; target: string; cap: string; since: number };

export type RescueRec = {
  hash: string;
  account: string;
  /** What the keeper sent (guard.rescue's amount, also RescueEvent.amount). */
  amount: string;
  /**
   * What Blend repaid (RescueReport.repaid: debt before minus debt after),
   * known only for this keeper's own submits. A rescue seen only through its
   * event has no repaid figure: report its amount as "amount sent".
   */
  repaid?: string;
  fee: string;
  hfBefore: string;
  hfAfter: string;
  /** null when the guard that ran it emits no rescue event (the pre-contract-pack guard). */
  auctionCancelled: boolean | null;
  ledger: number;
  at: string;
  source: "submit" | "event";
};

export type Check = { account: string; hf: string | null; trigger: string; error?: string };
export type Skip = { at: string; account: string; reason: string };
export type RunError = { at: string; message: string };

export type Status = {
  keeper: string;
  guard: string;
  pool: string;
  network: string;
  lastRun: string | null;
  lastRunOk: boolean;
  durationMs: number;
  scanLedger: number;
  watched: number;
  checked: number;
  candidates: number;
  belowTrigger: number;
  rescuesDone: number;
  /** PUSD, 7 decimals, as an integer string. */
  feesEarned: string;
  /** PUSD, 7 decimals: what Blend repaid in this keeper's own submitted rescues (RescueReport.repaid). */
  repaid?: string;
  /** PUSD, 7 decimals: the amount sent in rescues seen only through events, whose repaid figure is unknown. */
  amountSentEventsOnly?: string;
  lastRescue: RescueRec | null;
  lastError: RunError | null;
  recentSkips: Skip[];
  accounts: Check[];
};

export type State = {
  v: number;
  guard: string;
  keeper: string;
  scan: { cursor: string | null; startLedger: number | null };
  accounts: Record<string, AccountCfg>;
  /** address -> last ledger it appeared in a pool or guard event */
  candidates: Record<string, number>;
  /** Unused since checkedAt (healthPick); kept so older state files still load. */
  rotation: number;
  trustline: boolean;
  /** watched account -> ms of its last health check (healthPick); absent: never checked */
  checkedAt?: Record<string, number>;
  rescues: Record<string, RescueRec>;
  /** address -> the Wasm hash its instance runs (null: a built-in executable), read once for each registered address (keeper-run.ts ourRegistrations) */
  wasm?: Record<string, string | null>;
  /** OpenZeppelin smart account -> the two rule ids the Parachute policy reported when the keeper accepted it (keeper-run.ts ourRegistrations, oz.ts) */
  ozRules?: Record<string, { pool: number; debt: number }>;
  /** OZ account that runs a known wasm but was not accepted (no policy rules) -> ms of its last policy read; read again after OZ_RECHECK_MS */
  ozChecked?: Record<string, number>;
  /** the guard pair's Parachute policy that s.ozRules and s.ozChecked were read from (keeper-run.ts ozPolicyChanged) */
  ozPolicy?: string;
  /** OZ account -> when its next rescue may be tried and the current wait, after a rescue that failed on chain */
  ozBackoff?: Record<string, { until: number; ms: number }>;
  /** set once reviveOzCandidates (keeper-run.ts) has run on this state */
  ozRevived?: boolean;
  /** account -> the skip reason last logged for it (logOnce): an account that cannot be rescued is logged once per reason, not every run */
  skipLogged?: Record<string, string>;
  /** account -> ms when the keeper first deferred it to the demo oracle's lock holder */
  deferred?: Record<string, number>;
  /** paused account -> ms when the keeper last logged its "owner paused" skip (pausedSkipDue) */
  pausedLogged?: Record<string, number>;
  writtenAt: string | null;
  status: Status;
};

export function freshState(o: { guard: string; keeper: string; pool: string; network: string }): State {
  return {
    v: STATE_VERSION,
    guard: o.guard,
    keeper: o.keeper,
    scan: { cursor: null, startLedger: null },
    accounts: {},
    candidates: {},
    rotation: 0,
    trustline: false,
    rescues: {},
    writtenAt: null,
    status: {
      keeper: o.keeper,
      guard: o.guard,
      pool: o.pool,
      network: o.network,
      lastRun: null,
      lastRunOk: false,
      durationMs: 0,
      scanLedger: 0,
      watched: 0,
      checked: 0,
      candidates: 0,
      belowTrigger: 0,
      rescuesDone: 0,
      feesEarned: "0",
      lastRescue: null,
      lastError: null,
      recentSkips: [],
      accounts: [],
    },
  };
}

/** The stored state if it belongs to this guard and keeper, else a fresh one (a redeploy starts over). */
export function adopt(stored: unknown, o: { guard: string; keeper: string; pool: string; network: string }): State {
  const s = stored as Partial<State> | null;
  if (!s || s.v !== STATE_VERSION || s.guard !== o.guard || s.keeper !== o.keeper) return freshState(o);
  return s as State;
}

/** Adds addresses seen at `ledger`, skipping known infra and accounts already watched. */
export function addCandidates(s: State, addrs: Iterable<string>, ledger: number, exclude: ReadonlySet<string>): void {
  for (const a of addrs) {
    if (exclude.has(a) || s.accounts[a]) continue;
    s.candidates[a] = Math.max(s.candidates[a] ?? 0, ledger);
  }
}

/** Moves registered candidates to the watch list, refreshes configs, drops stale candidates. */
export function applyRegistrations(s: State, found: Record<string, Omit<AccountCfg, "since">>, latestLedger: number): void {
  for (const [a, cfg] of Object.entries(found)) {
    s.accounts[a] = { ...cfg, since: s.accounts[a]?.since ?? latestLedger };
    delete s.candidates[a];
  }
  for (const [a, seen] of Object.entries(s.candidates)) {
    if (latestLedger - seen > CANDIDATE_KEEP_LEDGERS) delete s.candidates[a];
  }
}

/**
 * While another address holds the demo oracle's lock, a scripted run (npm run
 * demo, the web demo, drill:auction) owns the price moves and rescues its own
 * loans: the public keeper waits, at most `capMs` per account, then rescues
 * anyway (a stuck run). `due`: accounts under their trigger this run.
 * Returns the accounts to defer now and the ones deferred for the first time.
 * Accounts no longer due, or every account once the lock is free, are cleared.
 */
export function lockDeferral(s: State, due: readonly string[], lockedByOther: boolean, nowMs: number, capMs: number): { defer: string[]; first: string[] } {
  const prev = s.deferred ?? {};
  const next: Record<string, number> = {};
  const defer: string[] = [];
  const first: string[] = [];
  if (lockedByOther) {
    for (const a of due) {
      const since = prev[a] ?? nowMs;
      next[a] = since;
      if (prev[a] === undefined) first.push(a);
      if (nowMs - since < capMs) defer.push(a);
    }
  }
  s.deferred = next;
  return { defer, first };
}

/**
 * Records a rescue by tx hash; a submit record and an event record of the
 * same tx merge, in either order. The submit's repaid figure (RescueReport)
 * and source are kept when the event arrives later; the event adds
 * auctionCancelled and its ledger.
 */
export function recordRescue(s: State, r: RescueRec): boolean {
  const had = s.rescues[r.hash];
  if (!had) {
    s.rescues[r.hash] = r;
    return true;
  }
  const submit = had.source === "submit" ? had : r.source === "submit" ? r : undefined;
  s.rescues[r.hash] = {
    ...had,
    ...r,
    repaid: submit?.repaid ?? had.repaid ?? r.repaid,
    source: submit ? "submit" : r.source,
    auctionCancelled: r.auctionCancelled ?? had.auctionCancelled,
    at: had.at,
  };
  return false;
}

/** The figure to show for a rescue: what Blend repaid when this keeper submitted it, else the amount sent (from the event). */
export function rescueAmount(r: Pick<RescueRec, "amount" | "repaid">): { label: "repaid" | "amount sent"; value: string } {
  return r.repaid !== undefined ? { label: "repaid", value: r.repaid } : { label: "amount sent", value: r.amount };
}

/**
 * repaid: the sum of RescueReport.repaid over this keeper's own submits;
 * sentOnly: the sum of the amounts sent in rescues seen only through events
 * (after a restart, or by an earlier run), which are not counted as repaid.
 */
export function totals(s: State): { rescuesDone: number; feesEarned: bigint; lastRescue: RescueRec | null; repaid: bigint; sentOnly: bigint } {
  const list = Object.values(s.rescues).sort((a, b) => a.ledger - b.ledger);
  return {
    rescuesDone: list.length,
    feesEarned: list.reduce((t, r) => t + BigInt(r.fee), 0n),
    lastRescue: list.at(-1) ?? null,
    repaid: list.reduce((t, r) => t + (r.repaid !== undefined ? BigInt(r.repaid) : 0n), 0n),
    sentOnly: list.reduce((t, r) => t + (r.repaid === undefined ? BigInt(r.amount) : 0n), 0n),
  };
}

/** Default most health checks in one run (Options.healthChecksPerRun). */
export const HEALTH_CHECKS_PER_RUN = 300;

/**
 * The accounts to health-check this run, at most `max`: those never checked
 * first (a new registration, in the order discovery found them: `since`, then
 * address), then the rest least recently checked first, a round-robin that
 * does not depend on insertion order or on the list's size. A new account is
 * therefore checked in the first run after discovery whenever fewer than
 * `max` accounts registered since the last run, however many are watched;
 * every account is checked at least every ceil(watched / max) runs. Drops
 * checkedAt entries of accounts no longer watched.
 */
export function healthPick(s: State, watched: readonly string[], max: number): string[] {
  const at = s.checkedAt ?? {};
  const keep = new Set(watched);
  for (const a of Object.keys(at)) if (!keep.has(a)) delete at[a];
  s.checkedAt = at;
  const since = (a: string) => s.accounts[a]?.since ?? 0;
  const order = [...watched].sort((a, b) => {
    const ca = at[a];
    const cb = at[b];
    if (ca === undefined || cb === undefined) {
      if (ca !== cb) return ca === undefined ? -1 : 1;
      return since(a) - since(b) || (a < b ? -1 : a > b ? 1 : 0);
    }
    return ca - cb || (a < b ? -1 : a > b ? 1 : 0);
  });
  return order.slice(0, Math.max(0, max));
}

/** Records this run's health checks for healthPick. */
export function markChecked(s: State, accounts: readonly string[], nowMs: number): void {
  const at = (s.checkedAt ??= {});
  for (const a of accounts) at[a] = nowMs;
}

/**
 * Addresses that appear in pool events but are never protected accounts: the
 * infra contracts and accounts of deployments/testnet.json, the asset
 * contracts and the keeper. Only the static infra list counts: a CLI
 * deployment also carries local user accounts in `contracts`
 * (deployment.ts splitDeployment), and those are exactly what discovery looks for.
 */
export function infraAddresses(st: Deployment, keeper: string): Set<string> {
  const out = new Set<string>([keeper]);
  for (const n of STATIC_CONTRACTS) if (st.contracts[n]) out.add(st.contracts[n]);
  for (const n of STATIC_ACCOUNTS) if (st.accounts[n]) out.add(st.accounts[n]);
  for (const a of Object.values(st.assets)) {
    out.add(a.sac);
    if (a.issuer) out.add(a.issuer);
  }
  return out;
}

/**
 * The ledger a getEvents cursor points at, or undefined. Stellar RPC paging
 * tokens on testnet read "<toid>-<event index>", with the ledger in the TOID's
 * high 32 bits (the cursor 0027518272077299711-4294967295 is ledger 6407096).
 * Used only as a hint to stop scanning; an unchanged cursor also stops it.
 */
export function cursorLedger(cursor: string | null): number | undefined {
  const m = cursor?.match(/^(\d+)-\d+$/);
  if (!m) return undefined;
  return Number(BigInt(m[1]!) >> 32n);
}

/** Whether an event scan is done for this run. */
export function scanDone(o: { moved: boolean; events: number; pageSize: number; cursor: string; latestLedger: number }): boolean {
  if (!o.moved) return true;
  const at = cursorLedger(o.cursor);
  return o.events < o.pageSize && at !== undefined && at >= o.latestLedger;
}

/** How often the keeper logs that it skipped the same paused account. */
export const PAUSED_LOG_EVERY_MS = 60 * 60_000;

/**
 * Whether to log (and record in recentSkips) the "owner paused" skip of
 * `account` now: the first time, then at most once per PAUSED_LOG_EVERY_MS.
 * Marks it logged when it returns true. A paused account stays under its
 * trigger run after run (the /break/ target does by design), so without this
 * every run would log the same line.
 */
export function pausedSkipDue(s: Pick<State, "pausedLogged">, account: string, now: number): boolean {
  const last = s.pausedLogged?.[account];
  if (last !== undefined && now - last < PAUSED_LOG_EVERY_MS) return false;
  s.pausedLogged = { ...s.pausedLogged, [account]: now };
  return true;
}

/** Forgets the account's paused-skip log time, so a later pause is logged at once. */
export function pausedSkipClear(s: Pick<State, "pausedLogged">, account: string): boolean {
  if (s.pausedLogged?.[account] === undefined) return false;
  const { [account]: _, ...rest } = s.pausedLogged;
  s.pausedLogged = rest;
  return true;
}

export function pushRecent<T>(list: T[], item: T): T[] {
  return [...list, item].slice(-RECENT);
}

/** How often an OZ account that runs a known wasm but has no Parachute policy rules is read again: a day. */
export const OZ_RECHECK_MS = 24 * 60 * 60 * 1000;

/** True the first time `reason` is given for `account` (and after a different one): log it then, not on every run. */
export function logOnce(s: Pick<State, "skipLogged">, account: string, reason: string): boolean {
  if (s.skipLogged?.[account] === reason) return false;
  s.skipLogged = { ...s.skipLogged, [account]: reason };
  return true;
}
