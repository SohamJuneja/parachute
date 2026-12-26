// npm run ttl: one TTL maintenance pass, the same one keeper:service runs
// once a day (packages/core/src/ttl.ts maintainTtl), then prints live_until
// for every entry. npm run ttl -- --read only prints.
//
// Entries: both guards and delegates and their pools, oracles, SACs, the demo
// backstop (keeper-run.ts ttlDependencies), every code entry they run, and the
// accounts this checkout knows: deployment users, the latest demo's users,
// the TestnetV2 drill account, and the CLI keeper's watched accounts
// (.keeper/state.json). keeper:service covers every account it discovers.
//
// Only accounts whose instance runs our account wasm are kept (others are
// logged and skipped); watched accounts stop at TTL_RENT_BUDGET_XLM (default 5).
//
// Key: KEEPER_SECRET, else .keys/keeper.json, else .keys/admin.json.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { poolViews, ttlDependencies } from "../packages/core/src/keeper-run.ts";
import { chain, loadKey, loadState, log, ROOT } from "./lib/net.ts";

async function main(): Promise<void> {
  const readOnly = process.argv.includes("--read");
  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json with a guard");
  const views = poolViews(st);
  const deps = ttlDependencies(views.map((view) => ({ view })));

  const known = new Set<string>();
  const addReg = (guard: string | undefined, account: string | undefined) => {
    if (!guard || !account || known.has(`${guard}/${account}`)) return;
    known.add(`${guard}/${account}`);
    deps.registrations.push({ guard, account });
  };
  for (const u of [...Object.values(st.users), ...Object.values(st.demo?.users ?? {})]) addReg(st.contracts.guard, u.account);
  const b = st.blendTestnetPool as (typeof st.blendTestnetPool & { drill?: { account?: string } }) | undefined;
  addReg(b?.guard, b?.drill?.account);
  const keeperState = join(ROOT, ".keeper", "state.json");
  if (existsSync(keeperState)) {
    for (const s of Object.values(JSON.parse(readFileSync(keeperState, "utf8")) as Record<string, { guard?: string; accounts?: Record<string, unknown> }>)) {
      if (views.some((v) => v.st.contracts.guard === s.guard)) for (const a of Object.keys(s.accounts ?? {})) addReg(s.guard, a);
    }
  }

  // A known account that is not registered (any more) has no entry to keep.
  const all = await core.dependencyEntries(chain, deps, { log });
  const seen = await core.readTtls(chain, all);
  const entries = all.filter((e, i) => !(e.label.startsWith("registration ") && seen.rows[i]!.state === "missing"));
  if (entries.length < all.length) log(`skipping ${all.length - entries.length} accounts with no registration`);
  let rows: core.TtlRow[];
  let latest: number;
  if (readOnly) {
    const r = await core.readTtls(chain, entries);
    rows = r.rows;
    latest = r.latestLedger;
  } else {
    const kp = process.env.KEEPER_SECRET ? Keypair.fromSecret(process.env.KEEPER_SECRET) : (loadKey("keeper") ?? loadKey("admin"));
    if (!kp) throw new Error("no key: set KEEPER_SECRET, or run npm run setup:testnet");
    const r = await core.maintainTtl(chain, kp, entries, log, { rentBudget: core.parseRentBudget(process.env.TTL_RENT_BUDGET_XLM) });
    rows = r.after;
    latest = r.latestLedger;
    for (const x of [...r.restored, ...r.extended]) log(`tx ${core.txLink(chain, x.hash)}`);
  }
  const { maxEntryTtl } = await core.stateArchival(chain);
  console.log(`\nlatest ledger ${latest}, network max entry TTL ${maxEntryTtl} (an entry can live until at most ${latest + maxEntryTtl - 1})`);
  const w = Math.max(...rows.map((r) => r.label.length));
  for (const r of rows) {
    const left = r.liveUntil !== undefined ? r.liveUntil - latest : undefined;
    const days = left !== undefined ? ` (${(left / core.LEDGERS_PER_DAY).toFixed(1)} days)` : "";
    console.log(`  ${r.label.padEnd(w)}  ${r.state === "live" ? `live_until ${r.liveUntil}${days}` : r.state}`);
  }
}

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
