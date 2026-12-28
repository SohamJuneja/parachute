// The demo oracle's run lock (contracts/mocks/demo_oracle/src/lib.rs).
//
// Every demo run shares one oracle. A run takes the lock for LOCK_TTL_LEDGERS,
// renews it before each step and releases it at the end, so no other run can
// move the price mid-run. While the lock is active only its holder may call
// set_price; an expired lock counts as free, so a run that dies frees the
// oracle within LOCK_TTL_LEDGERS ledgers.
//
// Hold cap: one holder keeps the lock at most MAX_HOLD_LEDGERS in total,
// renewals included; then the oracle is free for others for at least
// COOLDOWN_LEDGERS, and the holder's lock fails with HoldExhausted until then.
// acquire() waits through that like through another holder's lock, so a long
// run (demo:full waits about 180 ledgers for its auction fill) loses the lock
// for a moment and must set its price again after re-taking it (atCap tells
// when renewing no longer helps).

import { type Keypair, scValToNative } from "@stellar/stellar-sdk";
import { type Chain, invoke, isTransient, read, type Sent, sv } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { contractCodes } from "./errors.ts";

export const LOCK_TTL_LEDGERS = 40;
/** Testnet ledgers close every 5 s (measured with npm run ledger-time). */
export const LEDGER_SECONDS = 5;
export const LOCK_POLL_MS = 5_000;
/** Consecutive lock_status polls that may fail transiently (after the chain's own retries) while waiting. */
export const LOCK_POLL_FAILURES = 12;
/** OracleError codes (contracts/mocks/demo_oracle/src/lib.rs). */
export const ORACLE_LOCK_HELD = 402;
export const ORACLE_NOT_HOLDER = 403;
export const ORACLE_HOLD_EXHAUSTED = 405;
/** demo_oracle MAX_HOLD_LEDGERS and COOLDOWN_LEDGERS (contracts/mocks/demo_oracle/src/lib.rs). */
export const MAX_HOLD_LEDGERS = 120;
export const COOLDOWN_LEDGERS = 12;

export type LockInfo = { holder: string; ttl: number; expiresLedger: number; since: number };
/** `cooldown`: the wait is our own hold's cooldown (HoldExhausted), not another holder. */
export type LockWait = { holder: string; expiresLedger: number; secondsLeft: number; cooldown?: boolean };

type RawLock = { holder: string; ttl: number | bigint; expires_ledger: number | bigint; since?: number | bigint };
const toInfo = (r: RawLock): LockInfo => ({ holder: r.holder, ttl: Number(r.ttl), expiresLedger: Number(r.expires_ledger), since: Number(r.since ?? r.expires_ledger) });

/** The active lock, or undefined when the oracle is free (or the lock expired). */
export async function lockStatus(c: Chain, st: Deployment, source: string): Promise<LockInfo | undefined> {
  const r = await read<RawLock | null>(c, source, st.contracts.demo_oracle!, "lock_status");
  return r ? toInfo(r) : undefined;
}

export type FreeOracleOpts = {
  /** Addresses whose lock does not count (this run's own keys). */
  self?: string[];
  pollMs?: number;
  /** Called on every poll while another address holds the lock. */
  onWait?: (w: LockWait) => void;
};

/**
 * Waits, polling every pollMs, until no other address holds the demo oracle's
 * lock; it never takes the lock. For a step that moves no price but must not
 * land while another run's crash demo has XLM down (a loan move checks its
 * 1.01 floor on the price in its ledger): that run puts the price back before
 * it releases (protect.ts crashDrill, the web engine). Only for a pool whose
 * oracle is the demo oracle (TestnetV2's mock has no lock). Returns how long
 * it waited, 0 when the oracle was free.
 */
export async function waitForFreeOracle(c: Chain, st: Deployment, source: string, o: FreeOracleOpts = {}): Promise<number> {
  const pollMs = o.pollMs ?? LOCK_POLL_MS;
  const self = new Set(o.self ?? []);
  let waitingSince: number | null = null;
  let failedPolls = 0;
  for (;;) {
    let cur: LockInfo | undefined;
    try {
      cur = await lockStatus(c, st, source);
      failedPolls = 0;
    } catch (e) {
      if (!isTransient(e) || ++failedPolls > LOCK_POLL_FAILURES) throw e;
      c.warn(`lock_status poll ${failedPolls} of ${LOCK_POLL_FAILURES} failed (${e instanceof Error ? e.message : String(e)}); polling again`);
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    if (!cur || self.has(cur.holder)) return waitingSince === null ? 0 : Date.now() - waitingSince;
    waitingSince ??= Date.now();
    const latest = await c.server.getLatestLedger().then((l) => l.sequence, (e) => (isTransient(e) ? undefined : Promise.reject(e)));
    const left = latest === undefined ? cur.ttl : Math.max(0, cur.expiresLedger - latest);
    o.onWait?.({ holder: cur.holder, expiresLedger: cur.expiresLedger, secondsLeft: left * LEDGER_SECONDS });
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export type OracleLockOpts = {
  ttl?: number;
  pollMs?: number;
  /** Called on every poll while another holder has the lock. */
  onWait?: (w: LockWait) => void;
};

export class OracleLock {
  readonly holder: string;
  readonly ttl: number;
  /** Expiry of our lock as last written on chain, or null when we do not hold it. */
  expiresLedger: number | null = null;
  /** First ledger of our current hold (the cap counts from it), or null. */
  since: number | null = null;
  private readonly pollMs: number;
  private readonly onWait: ((w: LockWait) => void) | undefined;
  private readonly c: Chain;
  private readonly st: Deployment;
  private readonly kp: Keypair;

  constructor(c: Chain, st: Deployment, kp: Keypair, o: OracleLockOpts = {}) {
    this.c = c;
    this.st = st;
    this.kp = kp;
    this.holder = kp.publicKey();
    this.ttl = o.ttl ?? LOCK_TTL_LEDGERS;
    this.pollMs = o.pollMs ?? LOCK_POLL_MS;
    this.onWait = o.onWait;
  }

  private get oracle(): string {
    return this.st.contracts.demo_oracle!;
  }

  private took(sent: Sent): Sent {
    const info = sent.ret ? toInfo(scValToNative(sent.ret) as RawLock) : undefined;
    this.expiresLedger = info?.expiresLedger ?? sent.ledger + this.ttl;
    this.since = info?.since ?? null;
    return sent;
  }

  /** The ledger our hold ends at whatever we renew, or null. */
  get capLedger(): number | null {
    return this.since === null ? null : this.since + MAX_HOLD_LEDGERS;
  }

  /** Our lock already ends at the hold cap: renewing changes nothing, and after it expires acquire() waits COOLDOWN_LEDGERS. */
  get atCap(): boolean {
    const cap = this.capLedger;
    return this.expiresLedger !== null && cap !== null && this.expiresLedger >= cap;
  }

  /**
   * Takes the lock, first waiting (polling every pollMs) while someone else
   * holds it. Returns the lock transaction and how long it waited behind
   * another holder (0 when the oracle was free).
   */
  async acquire(): Promise<{ sent: Sent; waitedMs: number }> {
    let waitingSince: number | null = null;
    let failedPolls = 0;
    for (;;) {
      let cur: LockInfo | undefined;
      try {
        cur = await lockStatus(this.c, this.st, this.holder);
        failedPolls = 0;
      } catch (e) {
        // A busy RPC (still failing after the chain's own retries) is no reason to
        // give up a wait that changes nothing on chain: poll again, up to a cap.
        if (!isTransient(e) || ++failedPolls > LOCK_POLL_FAILURES) throw e;
        this.c.warn(`lock_status poll ${failedPolls} of ${LOCK_POLL_FAILURES} failed (${e instanceof Error ? e.message : String(e)}); polling again`);
        await new Promise((r) => setTimeout(r, this.pollMs));
        continue;
      }
      if (!cur || cur.holder === this.holder) {
        const waitedMs = waitingSince === null ? 0 : Date.now() - waitingSince;
        try {
          const sent = await invoke(this.c, this.kp, this.oracle, "lock", [sv.addr(this.holder), sv.u32(this.ttl)]);
          return { sent: this.took(sent), waitedMs };
        } catch (e) {
          const codes = contractCodes(e);
          // Our hold used its MAX_HOLD_LEDGERS: the oracle is free for others for
          // COOLDOWN_LEDGERS. Wait that out (polling) like another holder's lock.
          if (codes.includes(ORACLE_HOLD_EXHAUSTED)) {
            waitingSince ??= Date.now();
            const readyAt = (this.capLedger ?? 0) + COOLDOWN_LEDGERS;
            const latest = await this.c.server.getLatestLedger().then((l) => l.sequence, () => undefined);
            const left = latest === undefined || !this.capLedger ? COOLDOWN_LEDGERS : Math.max(0, readyAt - latest);
            this.onWait?.({ holder: this.holder, expiresLedger: readyAt, secondsLeft: left * LEDGER_SECONDS, cooldown: true });
            await new Promise((r) => setTimeout(r, this.pollMs));
            continue;
          }
          // Another run took it between our read and our transaction: wait for it.
          if (!codes.includes(ORACLE_LOCK_HELD)) throw e;
          continue;
        }
      }
      waitingSince ??= Date.now();
      const latest = await this.c.server.getLatestLedger().then((l) => l.sequence, (e) => (isTransient(e) ? undefined : Promise.reject(e)));
      const left = latest === undefined ? cur.ttl : Math.max(0, cur.expiresLedger - latest);
      this.onWait?.({ holder: cur.holder, expiresLedger: cur.expiresLedger, secondsLeft: left * LEDGER_SECONDS });
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  /**
   * Extends our lock by its ttl. If it lapsed (NotHolder), takes it again,
   * waiting if another run got it in the meantime.
   */
  async renew(): Promise<{ sent: Sent; waitedMs: number; reacquired: boolean }> {
    try {
      const sent = await invoke(this.c, this.kp, this.oracle, "renew", [sv.addr(this.holder)]);
      return { sent: this.took(sent), waitedMs: 0, reacquired: false };
    } catch (e) {
      if (!contractCodes(e).includes(ORACLE_NOT_HOLDER)) throw e;
      this.expiresLedger = null;
      return { ...(await this.acquire()), reacquired: true };
    }
  }

  /** Frees the lock (a no-op on chain when it already expired). */
  async release(): Promise<Sent> {
    const sent = await invoke(this.c, this.kp, this.oracle, "release", [sv.addr(this.holder)]);
    this.expiresLedger = null;
    // `since` is kept: a lock within COOLDOWN_LEDGERS continues the same hold on chain.
    return sent;
  }
}
