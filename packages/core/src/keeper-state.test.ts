import assert from "node:assert/strict";
import { mergeDeployment } from "./deployment.ts";
import { test } from "node:test";
import {
  addCandidates,
  adopt,
  applyRegistrations,
  CANDIDATE_KEEP_LEDGERS,
  freshState,
  pushRecent,
  RECENT,
  recordRescue,
  rescueAmount,
  totals,
  healthPick,
  markChecked,
  infraAddresses,
  lockDeferral,
  cursorLedger,
  scanDone,
  type RescueRec,
} from "./keeper-state.ts";

const IDS = { guard: "CGUARD", keeper: "GKEEPER", pool: "CPOOL", network: "Test SDF Network ; September 2015" };
const rec = (hash: string, fee: string, ledger: number, source: RescueRec["source"] = "submit"): RescueRec => ({
  hash, account: "CACC", amount: "100", fee, hfBefore: "1", hfAfter: "2", auctionCancelled: null, ledger, at: "t", source,
});

test("a state from another guard or keeper starts over", () => {
  const s = freshState(IDS);
  s.accounts.CACC = { trigger: "1", target: "2", cap: "3", since: 1 };
  assert.equal(Object.keys(adopt(s, IDS).accounts).length, 1);
  assert.equal(Object.keys(adopt(s, { ...IDS, guard: "CNEW" }).accounts).length, 0);
  assert.equal(Object.keys(adopt(s, { ...IDS, keeper: "GOTHER" }).accounts).length, 0);
  assert.equal(Object.keys(adopt(null, IDS).accounts).length, 0);
});

test("candidates skip infra and watched accounts, keep the latest ledger, and age out", () => {
  const s = freshState(IDS);
  s.accounts.CWATCHED = { trigger: "1", target: "2", cap: "3", since: 1 };
  addCandidates(s, ["CA", "CPOOL", "CWATCHED"], 100, new Set(["CPOOL"]));
  addCandidates(s, ["CA"], 90, new Set());
  assert.deepEqual(s.candidates, { CA: 100 });
  applyRegistrations(s, {}, 100 + CANDIDATE_KEEP_LEDGERS);
  assert.deepEqual(s.candidates, { CA: 100 });
  applyRegistrations(s, {}, 101 + CANDIDATE_KEEP_LEDGERS);
  assert.deepEqual(s.candidates, {});
});

test("a registered candidate moves to the watch list and keeps its first ledger on refresh", () => {
  const s = freshState(IDS);
  addCandidates(s, ["CA"], 10, new Set());
  applyRegistrations(s, { CA: { trigger: "10500000", target: "11500000", cap: "5000000000" } }, 20);
  assert.deepEqual(s.accounts.CA, { trigger: "10500000", target: "11500000", cap: "5000000000", since: 20 });
  assert.deepEqual(s.candidates, {});
  applyRegistrations(s, { CA: { trigger: "10600000", target: "11500000", cap: "5000000000" } }, 30);
  assert.equal(s.accounts.CA!.trigger, "10600000");
  assert.equal(s.accounts.CA!.since, 20);
});

test("a rescue seen twice (submit, then its event on a rescan) counts once", () => {
  const s = freshState(IDS);
  assert.equal(recordRescue(s, rec("h1", "5", 100)), true);
  assert.equal(recordRescue(s, { ...rec("h1", "5", 100, "event"), auctionCancelled: true }), false);
  assert.equal(recordRescue(s, rec("h2", "7", 120)), true);
  const t = totals(s);
  assert.equal(t.rescuesDone, 2);
  assert.equal(t.feesEarned, 12n);
  assert.equal(t.lastRescue!.hash, "h2");
  assert.equal(s.rescues.h1!.auctionCancelled, true);
});

test("B6: own rescues count RescueReport.repaid; rescues seen only in events count as amount sent", () => {
  const s = freshState(IDS);
  // Own submit: sent 100, Blend repaid 80 (the debt was smaller than the amount sent).
  recordRescue(s, { ...rec("own", "5", 100), amount: "100", repaid: "80" });
  // Its event arrives on the next scan, with the amount sent and no repaid figure: the submit's figure stays.
  recordRescue(s, { ...rec("own", "5", 100, "event"), amount: "100", auctionCancelled: false });
  assert.equal(s.rescues.own!.repaid, "80");
  assert.equal(s.rescues.own!.source, "submit");
  assert.equal(s.rescues.own!.auctionCancelled, false);
  // The other order (event first, e.g. a rescan race) ends the same.
  recordRescue(s, { ...rec("own2", "1", 101, "event"), amount: "50" });
  recordRescue(s, { ...rec("own2", "1", 101), amount: "50", repaid: "50" });
  assert.equal(s.rescues.own2!.repaid, "50");
  assert.equal(s.rescues.own2!.source, "submit");
  // Seen only in events (after a restart): no repaid figure.
  recordRescue(s, { ...rec("old", "2", 90, "event"), amount: "30" });
  assert.deepEqual(rescueAmount(s.rescues.own!), { label: "repaid", value: "80" });
  assert.deepEqual(rescueAmount(s.rescues.old!), { label: "amount sent", value: "30" });
  const t = totals(s);
  assert.equal(t.repaid, 130n);
  assert.equal(t.sentOnly, 30n);
  assert.equal(t.rescuesDone, 3);
});

test("healthPick: every account is checked within ceil(n / max) runs, least recently checked first", () => {
  const s = freshState(IDS);
  const all = ["a", "b", "c", "d", "e"];
  for (const a of all) s.accounts[a] = { trigger: "1", target: "2", cap: "3", since: 10 };
  assert.deepEqual(healthPick(s, all, 10), all);
  const seen: string[] = [];
  for (let run = 0; run < 3; run++) {
    const pick = healthPick(s, all, 2);
    assert.equal(pick.length, 2);
    markChecked(s, pick, 1_000 + run);
    seen.push(...pick);
  }
  assert.deepEqual(new Set(seen), new Set(all));
  // Runs: [a, b], [c, d], [e, a]. Next is b, now the one checked longest ago.
  assert.deepEqual(seen, ["a", "b", "c", "d", "e", "a"]);
  assert.deepEqual(healthPick(s, all, 1), ["b"]);
});

test("healthPick: a newly registered account is checked in the next run, however many accounts are watched", () => {
  const s = freshState(IDS);
  const N = 10_000;
  const old = Array.from({ length: N }, (_, i) => `C${String(i).padStart(6, "0")}`);
  for (const a of old) s.accounts[a] = { trigger: "1", target: "2", cap: "3", since: 100 };
  // Several runs, so every old account has a checkedAt of some age.
  for (let run = 0; run < Math.ceil(N / 300); run++) markChecked(s, healthPick(s, old, 300), run);
  assert.equal(Object.keys(s.checkedAt!).length, N);
  // A new registration, sorting last by address and discovered last.
  const fresh = "CZZZZZZ";
  s.accounts[fresh] = { trigger: "1", target: "2", cap: "3", since: 900 };
  const watched = [...old, fresh].sort();
  const pick = healthPick(s, watched, 300);
  assert.equal(pick[0], fresh, "first in the very next run");
  assert.equal(pick.length, 300);
  // Within the never-checked, discovery order (since) decides, not the address.
  const s2 = freshState(IDS);
  s2.accounts["Ca"] = { trigger: "1", target: "2", cap: "3", since: 50 };
  s2.accounts["Cb"] = { trigger: "1", target: "2", cap: "3", since: 40 };
  assert.deepEqual(healthPick(s2, ["Ca", "Cb"], 1), ["Cb"]);
  // An account no longer watched leaves checkedAt.
  healthPick(s, [fresh], 1);
  assert.deepEqual(Object.keys(s.checkedAt!), []);
});

test("recent lists keep the last few", () => {
  let l: number[] = [];
  for (let i = 0; i < RECENT + 3; i++) l = pushRecent(l, i);
  assert.deepEqual(l, [3, 4, 5, 6, 7]);
});

test("infra excludes the static contracts, never a local user account", () => {
  const st = mergeDeployment(
    {
      network: { rpc: "r", passphrase: "p" }, runId: "x", createdAt: "t", wasm: {}, deployedWasm: {},
      accounts: { admin: "GADMIN" },
      assets: { pusd: { code: "PUSD", issuer: "GISSUER", sac: "CPUSD" } },
      contracts: { pool: "CPOOL", guard: "CGUARD" },
    },
    { contracts: { protected_account: "CUSER" }, accounts: { user_owner: "GOWNER" } },
  );
  const x = infraAddresses(st, "GKEEPER");
  for (const a of ["CPOOL", "CGUARD", "GADMIN", "CPUSD", "GISSUER", "GKEEPER"]) assert.ok(x.has(a), a);
  assert.ok(!x.has("CUSER"));
});

test("event scan stops at the tip or on an unchanged cursor, not on a quiet window", () => {
  assert.equal(cursorLedger("0027518272077299711-4294967295"), 6407096);
  assert.equal(cursorLedger("garbage"), undefined);
  const page = { pageSize: 1000, latestLedger: 6407302 };
  // empty page whose window ended long before the tip: keep going
  assert.equal(scanDone({ ...page, moved: true, events: 0, cursor: `${(6296341n << 32n).toString().padStart(19, "0")}-4294967295` }), false);
  // empty page at the tip: done
  assert.equal(scanDone({ ...page, moved: true, events: 0, cursor: `${(6407302n << 32n).toString().padStart(19, "0")}-4294967295` }), true);
  // full page at the tip: more events may follow
  assert.equal(scanDone({ ...page, moved: true, events: 1000, cursor: `${(6407302n << 32n).toString().padStart(19, "0")}-1` }), false);
  // unchanged cursor: done, whatever it says
  assert.equal(scanDone({ ...page, moved: false, events: 0, cursor: "x" }), true);
});

test("lock deferral: wait for the lock holder, at most the cap, and reset when the lock is free", () => {
  const s = freshState({ guard: "G", keeper: "K", pool: "P", network: "N" });
  const cap = 30 * 60_000;
  let d = lockDeferral(s, ["A", "B"], true, 0, cap);
  assert.deepEqual(d, { defer: ["A", "B"], first: ["A", "B"] });
  d = lockDeferral(s, ["A", "B"], true, 60_000, cap);
  assert.deepEqual(d, { defer: ["A", "B"], first: [] }); // logged once
  d = lockDeferral(s, ["A"], true, cap, cap); // B was rescued by the lock holder; A hit the cap
  assert.deepEqual(d, { defer: [], first: [] });
  assert.deepEqual(Object.keys(s.deferred!), ["A"]);
  d = lockDeferral(s, ["A"], false, cap + 1, cap); // lock free: rescue now, forget the timer
  assert.deepEqual(d, { defer: [], first: [] });
  assert.deepEqual(s.deferred, {});
  d = lockDeferral(s, ["A"], true, cap + 2, cap); // a new lock starts a new wait
  assert.deepEqual(d, { defer: ["A"], first: ["A"] });
});

test("pool views: the demo pool and Blend TestnetV2, each seen as the deployment", async () => {
  const { poolViews } = await import("./keeper-run.ts");
  const { readFileSync } = await import("node:fs");
  const json = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8"));
  const views = poolViews(json);
  assert.equal(views.length, 2);
  const [demo, blend] = views;
  assert.equal(demo!.st.contracts.guard, json.contracts.guard);
  assert.equal(demo!.deferToLock, true);
  const b = json.blendTestnetPool;
  assert.equal(blend!.st.contracts.guard, b.guard);
  assert.equal(blend!.st.contracts.pool, b.pool);
  assert.equal(blend!.st.contracts.rescue_delegate, b.rescue_delegate);
  assert.equal(blend!.st.contracts.demo_oracle, b.oracle);
  assert.equal(blend!.st.assets.pusd!.sac, b.assets.USDC);
  assert.equal(blend!.st.assets.pusd!.issuer, b.usdcIssuer);
  assert.equal(blend!.st.assets.xlm!.sac, b.assets.XLM);
  assert.equal(blend!.deferToLock, false);
  // The demo view is untouched by the second one.
  assert.equal(demo!.st.assets.pusd!.sac, json.assets.pusd.sac);
});

test("the owner-paused skip is logged once, then at most once an hour, and again at once after a resume", async () => {
  const { pausedSkipDue, pausedSkipClear, PAUSED_LOG_EVERY_MS } = await import("./keeper-state.ts");
  const s: { pausedLogged?: Record<string, number> } = {};
  const t = 1_000_000;
  assert.equal(pausedSkipDue(s, "CA", t), true);
  assert.equal(pausedSkipDue(s, "CA", t + 60_000), false);
  assert.equal(pausedSkipDue(s, "CA", t + PAUSED_LOG_EVERY_MS - 1), false);
  assert.equal(pausedSkipDue(s, "CB", t + 60_000), true, "each account has its own hour");
  assert.equal(pausedSkipDue(s, "CA", t + PAUSED_LOG_EVERY_MS), true);
  assert.equal(pausedSkipClear(s, "CA"), true);
  assert.equal(pausedSkipClear(s, "CA"), false);
  assert.equal(pausedSkipDue(s, "CA", t + PAUSED_LOG_EVERY_MS + 1), true, "a fresh pause logs at once");
  assert.deepEqual(Object.keys(s.pausedLogged!).sort(), ["CA", "CB"]);
});
