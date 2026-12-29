// npm run keeper:service: the public keeper as a long-running service
// (deploy/azure/ runs it under systemd).
//
//   - The same run as npm run keeper -- --watch (packages/core/src/keeper-run.ts),
//     for both guards in deployments/testnet.json (the demo pool's and
//     blendTestnetPool's, poolViews): discover every account registered with
//     the guard from pool and guard events, health-check them, rescue any
//     under its trigger when the fee is worth it (packages/core/src/economics.ts).
//     One run per new ledger.
//   - State lives in memory only. After a restart discovery rebuilds it from
//     chain data: the event scan starts again at the guard's deploy ledger
//     (or the oldest ledger the RPC still keeps, getHealth oldestLedger) and
//     each candidate is confirmed against the guard's storage.
//   - Heartbeat every 2 minutes: a 1-stroop XLM payment to itself with the
//     text memo "parachute: watching N" (packages/core/src/heartbeat.ts), N
//     counted over both guards. The status badge reads it from Horizon.
//   - Keeps the demo oracle's prices fresh (re-stamps when older than an hour
//     and the oracle is unlocked), as the CLI keeper does.
//   - TTL maintenance 5 minutes after start and then once a day
//     (packages/core/src/ttl.ts maintainTtl): ExtendFootprintTTL up to the
//     network's max entry TTL for every entry the keeper depends on (both
//     guards and delegates, their code, the oracles, SACs, pools, the demo
//     backstop, and each watched account's instance, code and registration),
//     RestoreFootprint first for any archived one. Our own entries and the
//     shared contracts go first; watched accounts count only when their
//     instance runs our account wasm, and stop at a rent budget per pass
//     on watched accounts (TTL_RENT_BUDGET_XLM, default 5). Each transaction has its own
//     try/catch, so one failure does not stop the rest. One "ttl" line per
//     extend and restore, and a "ttl done" line with every entry's live_until.
//   - Logs one JSON object per line on stdout (journald keeps them).
//   - Exits non-zero on a fatal error so systemd restarts it: bad or unfunded
//     key at start, FATAL_RUN_FAILURES runs in a row failing, or
//     FATAL_HEARTBEAT_FAILURES heartbeats in a row failing.
//
// Key: KEEPER_SECRET (systemd reads it from a root-only EnvironmentFile).

import { BASE_FEE, Keypair, Memo, Operation, Asset, TransactionBuilder } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import { type KV, poolViews, runAll, ttlDependencies } from "../../packages/core/src/keeper-run.ts";
import { HEALTH_CHECKS_PER_RUN } from "../../packages/core/src/keeper-state.ts";
import { loadState } from "../../scripts/lib/net.ts";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const FATAL_RUN_FAILURES = Number(process.env.FATAL_RUN_FAILURES ?? 60);
const FATAL_HEARTBEAT_FAILURES = Number(process.env.FATAL_HEARTBEAT_FAILURES ?? 3);
const PRICE_CHECK_EVERY_MS = 10 * 60 * 1000;
const POLL_MS = 1000;
/** First TTL maintenance this long after start, once discovery has caught up (a few runs of event pages). */
const TTL_FIRST_AFTER_MS = 5 * 60 * 1000;
/** Most one TTL pass spends (XLM); watched accounts wait for the next pass beyond it (ttl.ts maintainTtl). */
const TTL_RENT_BUDGET = core.parseRentBudget(process.env.TTL_RENT_BUDGET_XLM);

type Fields = Record<string, unknown>;
const emit = (level: "info" | "warn" | "error", msg: string, f: Fields = {}): void => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...f }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (level === "info" ? process.stdout : process.stderr).write(line + "\n");
};
const fatal = (msg: string, f: Fields = {}): never => {
  emit("error", `fatal: ${msg}`, f);
  process.exit(1);
};

/** State in memory only: a restart rebuilds it from chain data. */
const memoryKv = (): KV => {
  const m = new Map<string, string>();
  return {
    async get(key) {
      const v = m.get(key);
      return v === undefined ? null : JSON.parse(v);
    },
    async put(key, value) {
      m.set(key, value);
    },
  };
};

async function main(): Promise<void> {
  const secret = process.env.KEEPER_SECRET;
  if (!secret) fatal("KEEPER_SECRET is not set");
  let kp: Keypair;
  try {
    kp = Keypair.fromSecret(secret!);
  } catch {
    return fatal("KEEPER_SECRET is not a valid secret key");
  }
  const me = kp.publicKey();
  const st = loadState();
  if (!st?.contracts.guard) fatal("no deployments/testnet.json with a guard");
  const deployment = st!;
  const chain = core.makeChain({
    rpcUrl: RPC_URL,
    passphrase: deployment.network.passphrase,
    explorer: EXPLORER,
    log: (m) => emit("info", m),
    print: (m) => emit("info", m),
    warn: (m) => emit("warn", `retrying: ${m}`),
  });
  if (!(await core.accountExists(chain, me))) fatal(`keeper ${me} is not funded`, { friendbot: `https://friendbot.stellar.org/?addr=${me}` });
  const views = poolViews(deployment);
  emit("info", "start", { keeper: me, guards: views.map((v) => ({ name: v.name, guard: v.st.contracts.guard, pool: v.st.contracts.pool })), rpc: RPC_URL, runId: deployment.runId });

  const kv = memoryKv();
  const opts = {
    subrequestBudget: Number(process.env.SUBREQUEST_BUDGET ?? "10000"),
    // Least recently checked first, never-checked (new) accounts before all (core healthPick).
    healthChecksPerRun: Number(process.env.HEALTH_CHECKS_PER_RUN ?? String(HEALTH_CHECKS_PER_RUN)),
    writeMinIntervalS: 0,
    log: (m: string) => emit("info", m),
  };
  let watching = 0;
  let runFailures = 0;
  let beatFailures = 0;
  let lastLedger = 0;
  let lastBeat = 0;
  let lastPriceCheck = 0;
  // So the first maintenance runs TTL_FIRST_AFTER_MS after start.
  let lastTtl = Date.now() - core.TTL_MAINTENANCE_EVERY_MS + TTL_FIRST_AFTER_MS;
  let lastResults: Awaited<ReturnType<typeof runAll>> = [];
  const seen = new Set<string>();
  /** Registered accounts the TTL pass ignored (not our account wasm), so each is logged once. */
  const ignored = new Set<string>();
  // OZ accounts admitted to TTL upkeep (ttl.ts DependencyOptions.ozUpkeep); in memory, like the rest of this service's state.
  const ozUpkeep = new Set<string>();

  const run = async (ledger: number): Promise<void> => {
    const results = await runAll(views, kv, kp.secret(), opts);
    lastResults = results;
    let ok = true;
    const errors: string[] = [];
    watching = 0;
    for (const { view, state: s } of results) {
      const x = s.status;
      watching += x.watched;
      for (const r of Object.values(s.rescues)) {
        if (seen.has(r.hash)) continue;
        seen.add(r.hash);
        // Rescues by this keeper found in guard events after a restart are history, not new.
        // repaid is RescueReport.repaid (what Blend repaid); amountSent is what the keeper sent.
        if (r.source === "submit") {
          emit("info", "rescue", { pool: view.name, guard: view.st.contracts.guard, account: r.account, hash: r.hash, tx: core.txLink(chain, r.hash), repaid: r.repaid, amountSent: r.amount, fee: r.fee, hfBefore: r.hfBefore, hfAfter: r.hfAfter });
        } else {
          emit("info", "rescue seen in events", { pool: view.name, account: r.account, hash: r.hash, amountSent: r.amount, fee: r.fee, hfBefore: r.hfBefore, hfAfter: r.hfAfter });
        }
      }
      if (!x.lastRunOk) {
        ok = false;
        errors.push(`${view.name}: ${x.lastError?.message}`);
      }
      emit("info", "run", { pool: view.name, ledger, ok: x.lastRunOk, watched: x.watched, checked: x.checked, candidates: x.candidates, belowTrigger: x.belowTrigger, rescues: x.rescuesDone, feesEarned: x.feesEarned, repaid: x.repaid, amountSentEventsOnly: x.amountSentEventsOnly, ms: x.durationMs });
    }
    if (ok) {
      runFailures = 0;
    } else {
      runFailures++;
      emit("warn", "run failed", { ledger, failuresInARow: runFailures, errors });
      if (runFailures >= FATAL_RUN_FAILURES) fatal(`${runFailures} runs in a row failed`, { errors });
    }
  };

  /** Extends (and if needed restores) every entry the keeper depends on. A failure is retried an hour later. */
  const ttl = async (): Promise<void> => {
    try {
      const ttlLog = (m: string) => emit("info", m);
      const entries = await core.dependencyEntries(chain, ttlDependencies(lastResults.length ? lastResults : views.map((view) => ({ view }))), {
        log: ttlLog,
        logged: ignored,
        ozUpkeep,
        // Each pass reads the rule ids again, so rules an owner replaced are the ones kept alive.
        ozRules: (policy, account) => core.ozRules(chain, me, policy, account),
      });
      const r = await core.maintainTtl(chain, kp, entries, ttlLog, { rentBudget: TTL_RENT_BUDGET });
      lastTtl = Date.now();
      emit("info", "ttl done", {
        latestLedger: r.latestLedger,
        extendTo: r.extendTo,
        maxEntryTtl: r.maxEntryTtl,
        infra: entries.filter((e) => e.group !== "watched").length,
        watched: entries.filter((e) => e.group === "watched").length,
        extended: r.extended.map((x) => ({ hash: x.hash, entries: x.labels.length, fee: x.fee })),
        restored: r.restored.map((x) => ({ hash: x.hash, entries: x.labels, fee: x.fee })),
        failed: r.failed,
        overBudget: r.overBudget.length,
        spentXlm: core.fmt7(r.spent),
        watchedSpentXlm: core.fmt7(r.watchedSpent),
        rentBudgetXlm: core.fmt7(r.rentBudget),
        liveUntil: Object.fromEntries(r.after.map((row) => [row.label, row.state === "live" ? row.liveUntil : row.state])),
      });
    } catch (e) {
      lastTtl = Date.now() - core.TTL_MAINTENANCE_EVERY_MS + 60 * 60 * 1000;
      emit("warn", "ttl failed, retrying in an hour", { error: core.describeError(e) });
    }
  };

  const heartbeat = async (): Promise<void> => {
    const memo = core.heartbeatMemo(watching);
    try {
      const account = await chain.server.getAccount(me);
      const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: deployment.network.passphrase })
        .addOperation(Operation.payment({ destination: me, asset: Asset.native(), amount: "0.0000001" }))
        .addMemo(Memo.text(memo))
        .setTimeout(120)
        .build();
      tx.sign(kp);
      const r = await core.sendAndPoll(chain, tx, "heartbeat");
      beatFailures = 0;
      emit("info", "heartbeat", { memo, hash: r.hash, fee: r.feeCharged });
    } catch (e) {
      beatFailures++;
      emit("warn", "heartbeat failed", { failuresInARow: beatFailures, error: core.describeError(e) });
      if (beatFailures >= FATAL_HEARTBEAT_FAILURES) fatal(`${beatFailures} heartbeats in a row failed`);
    }
  };

  for (;;) {
    try {
      const seq = (await chain.server.getLatestLedger()).sequence;
      if (seq > lastLedger) {
        lastLedger = seq;
        if (Date.now() - lastPriceCheck > PRICE_CHECK_EVERY_MS) {
          const sent = await core.ensureFreshPrices(chain, deployment, kp, me);
          if (sent.length) emit("info", "prices re-stamped", { hashes: sent.map((t) => t.hash) });
          lastPriceCheck = Date.now();
        }
        await run(seq);
        // Between runs, so the watched accounts are known and it never races a rescue for the sequence number.
        if (Date.now() - lastTtl >= core.TTL_MAINTENANCE_EVERY_MS) await ttl();
      }
    } catch (e) {
      runFailures++;
      emit("warn", "loop error", { failuresInARow: runFailures, error: core.describeError(e) });
      if (runFailures >= FATAL_RUN_FAILURES) fatal(`${runFailures} runs in a row failed`);
    }
    // Between runs, so the heartbeat never races a rescue for the account's sequence number.
    if (Date.now() - lastBeat >= core.HEARTBEAT_EVERY_S * 1000) {
      lastBeat = Date.now();
      await heartbeat();
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

process.on("unhandledRejection", (e) => fatal("unhandled rejection", { error: core.describeError(e) }));
process.on("SIGTERM", () => {
  emit("info", "stop: SIGTERM");
  process.exit(0);
});
main().catch((e) => fatal("uncaught", { error: core.describeError(e) }));
