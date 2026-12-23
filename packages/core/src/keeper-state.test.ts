import assert from "node:assert/strict";
import { mergeDeployment } from "./deployment.ts";
import { test } from "node:test";
import {
  addCandidates,
  adopt,
  applyRegistrations,
  CANDIDATE_KEEP_LEDGERS,
  feeWorthIt,
  freshState,
  pushRecent,
  RECENT,
  recordRescue,
  totals,
  healthWindow,
  infraAddresses,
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

test("the health window covers every account across runs when they do not fit", () => {
  const all = ["a", "b", "c", "d", "e"];
  assert.deepEqual(healthWindow(all, 7, 10), { pick: all, next: 0 });
  const seen: string[] = [];
  let r = 0;
  for (let i = 0; i < 3; i++) {
    const w = healthWindow(all, r, 2);
    seen.push(...w.pick);
    r = w.next;
  }
  assert.deepEqual(new Set(seen), new Set(all));
});

test("fee rule: fee worth at least 1.5x the network fee at oracle prices", () => {
  const S7 = 10_000_000n;
  // network fee 1 XLM at $0.30 = $0.30; 1.5x = $0.45.
  assert.equal(feeWorthIt(4_500_000n, S7, S7, 3_000_000n, 15_000n), true); // $0.45
  assert.equal(feeWorthIt(4_499_999n, S7, S7, 3_000_000n, 15_000n), false);
  assert.equal(feeWorthIt(23_152_273n, S7, 1_000_000n, 3_000_000n, 15_000n), true); // spike fee vs 0.1 XLM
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
