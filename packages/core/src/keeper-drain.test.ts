// B1 (keeper drain) and B7 (bounded restores), against a fake Chain (fake-chain.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, nativeToScVal, SorobanDataBuilder, type Transaction, xdr } from "@stellar/stellar-sdk";
import { cid, FakeLedger, MAX_ENTRY_TTL } from "./fake-chain.ts";
import { eachIsolated, ourRegistrations } from "./keeper-run.ts";
import { freshState } from "./keeper-state.ts";
import { Keeper, MAX_PREPARE_RESTORES } from "./rescuer.ts";
import { NeedsRestore } from "./chain.ts";
import { codeKey, dependencyEntries, instanceKey, LEDGERS_PER_DAY, maintainTtl, parseRentBudget, registrationKey, type TtlEntry, WATCHED_EXTEND_WITHIN_LEDGERS } from "./ttl.ts";
import { StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

const OURS = "aa".repeat(32);
const HOSTILE = "ee".repeat(32);
const GUARD_WASM = "11".repeat(32);
const GUARD = cid(1);
const POOL = cid(2);
const SAC = cid(3);
const LATEST = 1_000_000;
/** Live, but more than TTL_SLACK_LEDGERS short of latest + extendTo, so due for an extend. */
const SOON = LATEST + 50_000;

const kp = Keypair.random();

/** A ledger with the guard, a pool and a SAC, our account code, `good` accounts running our wasm and `bad` ones running a stranger's. */
function world(good: number, bad: number, hooks = {}) {
  const l = new FakeLedger(LATEST, hooks);
  l.contract(GUARD, GUARD_WASM, SOON);
  l.contract(POOL, "22".repeat(32), SOON);
  l.contract(SAC, null, SOON);
  l.put(codeKey(GUARD_WASM), {}, SOON);
  l.put(codeKey("22".repeat(32)), {}, SOON);
  l.put(codeKey(OURS), {}, SOON);
  l.put(codeKey(HOSTILE), {}, SOON);
  const goods = Array.from({ length: good }, (_, i) => cid(100 + i));
  const bads = Array.from({ length: bad }, (_, i) => cid(200 + i));
  for (const a of goods) {
    l.contract(a, OURS, SOON);
    l.registration(GUARD, a, SOON);
  }
  for (const a of bads) {
    l.contract(a, HOSTILE, SOON);
    l.registration(GUARD, a, SOON);
  }
  const deps = {
    contracts: [
      { label: "guard", id: GUARD },
      { label: "pool", id: POOL },
      { label: "PUSD SAC", id: SAC },
    ],
    registrations: [...goods, ...bads].map((account) => ({ guard: GUARD, account })),
    accountWasm: OURS,
  };
  return { l, goods, bads, deps };
}

const b64 = (k: xdr.LedgerKey) => k.toXDR("base64");

test("B1a: the TTL pass leaves out a hostile registration whose account runs a foreign wasm hash, and logs it once", async () => {
  const { l, goods, bads, deps } = world(2, 1);
  const logs: string[] = [];
  const logged = new Set<string>();
  const entries = await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m), logged });
  const keys = new Set(entries.map((e) => b64(e.key)));
  for (const a of bads) {
    assert.ok(!keys.has(b64(instanceKey(a))), "no hostile instance");
    assert.ok(!keys.has(b64(registrationKey(GUARD, a))), "no hostile registration");
  }
  assert.ok(!keys.has(b64(codeKey(HOSTILE))), "no hostile code");
  for (const a of goods) assert.ok(keys.has(b64(registrationKey(GUARD, a))));
  assert.ok(keys.has(b64(codeKey(OURS))), "our account code is kept, as infra");
  assert.equal(logs.filter((m) => m.includes(bads[0]!)).length, 1);
  await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m), logged });
  assert.equal(logs.filter((m) => m.includes(bads[0]!)).length, 1, "logged once across passes");

  // And the pass itself never pays for the hostile account.
  await maintainTtl(l.chain(), kp, entries, () => {});
  const paid = new Set(l.sent.flatMap((s) => s.keys));
  for (const a of bads) assert.ok(!paid.has(b64(instanceKey(a))) && !paid.has(b64(registrationKey(GUARD, a))));
  assert.equal(l.liveUntil(instanceKey(bads[0]!)), SOON);
  assert.equal(l.liveUntil(registrationKey(GUARD, goods[0]!)), LATEST + MAX_ENTRY_TTL - 1);
});

test("B1a: discovery watches only registrations whose account runs our account wasm, reads each once and logs a foreign one once", async () => {
  const { l, goods, bads } = world(1, 1);
  const s = freshState({ guard: GUARD, keeper: kp.publicKey(), pool: POOL, network: "test" });
  s.accounts[bads[0]!] = { trigger: "1", target: "2", cap: "3", since: 1 }; // from an older state
  const found = Object.fromEntries([...goods, ...bads].map((a) => [a, { trigger: "1", target: "2", cap: "3" }]));
  const logs: string[] = [];
  let reads = 0;
  const ok = await ourRegistrations(l.chain(), s, found, OURS, (m) => logs.push(m), () => reads++);
  assert.deepEqual(Object.keys(ok), goods);
  assert.equal(s.accounts[bads[0]!], undefined, "dropped from the watch list");
  assert.equal(s.wasm?.[bads[0]!], HOSTILE);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /ignoring registered account .* wasm eeeeeeee, not our account wasm aaaaaaaa/);
  const again = await ourRegistrations(l.chain(), s, found, OURS, (m) => logs.push(m), () => reads++);
  assert.deepEqual(Object.keys(again), goods);
  assert.equal(logs.length, 1, "logged once");
  assert.equal(reads, 1, "each address read once");
});

test("B1b: infra entries are extended before any watched account, in their own transactions", async () => {
  const { l, deps } = world(30, 0);
  const entries = await dependencyEntries(l.chain(), deps);
  // Shuffle so the order comes from the groups, not the input.
  const shuffled = [...entries].reverse();
  await maintainTtl(l.chain(), kp, shuffled, () => {});
  const groupOf = new Map(entries.map((e) => [b64(e.key), e.group]));
  const groups = l.sent.map((s) => [...new Set(s.keys.map((k) => groupOf.get(k)))]);
  for (const g of groups) assert.equal(g.length, 1, "a transaction never mixes infra and watched entries");
  assert.equal(groups[0]![0], "infra");
  const firstWatched = groups.findIndex((g) => g[0] === "watched");
  assert.ok(firstWatched > 0 && groups.slice(firstWatched).every((g) => g[0] === "watched"));
});

test("B1c: a failing batch is logged and the next batches still run", async () => {
  const { l, deps } = world(60, 0);
  const entries = await dependencyEntries(l.chain(), deps);
  let extends_ = 0;
  l.hooks.send = (kind) => {
    if (kind === "extend" && ++extends_ === 2) throw new Error("txBadSeq: injected failure");
  };
  const logs: string[] = [];
  const r = await maintainTtl(l.chain(), kp, entries, (m) => logs.push(m), { rentBudget: 1_000_000_000n });
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0]!.error, /injected failure/);
  assert.ok(logs.some((m) => m.includes("failed, going on with the next")));
  // 9 infra entries in 1 batch, 120 watched entries in 5 batches of 25: the 2nd extend failed, the other 5 landed.
  assert.equal(r.extended.length, extends_ - 1);
  assert.equal(extends_, 6);
  const failed = new Set(r.failed[0]!.labels);
  const after = new Map(r.after.map((x) => [x.label, x]));
  for (const e of entries) {
    const want = failed.has(e.label) ? SOON : LATEST + MAX_ENTRY_TTL - 1;
    assert.equal(after.get(e.label)!.liveUntil, want, e.label);
  }
});

test("B1c: a batch whose simulation fails does not stop later batches", async () => {
  const { l, deps } = world(60, 0);
  const entries = await dependencyEntries(l.chain(), deps);
  let sims = 0;
  l.hooks.simulate = (kind) => (kind === "extend" && ++sims === 3 ? { id: "1", latestLedger: LATEST, error: "HostError: injected", events: [], _parsed: true } : undefined);
  const r = await maintainTtl(l.chain(), kp, entries, () => {}, { rentBudget: 1_000_000_000n });
  assert.equal(r.failed.length, 1);
  assert.equal(r.extended.length, 5);
});

test("B1d: the rent budget stops spending on watched accounts; infra is outside it", async () => {
  const { l, deps } = world(100, 0);
  const entries = await dependencyEntries(l.chain(), deps);
  // Each extend costs 1 XLM of resource fee (+20% margin declared, +100 stroops inclusion).
  l.hooks.resourceFee = () => 10_000_000n;
  const budget = parseRentBudget("5");
  assert.equal(budget, 50_000_000n);
  const logs: string[] = [];
  const r = await maintainTtl(l.chain(), kp, entries, (m) => logs.push(m), { rentBudget: budget });
  const declared = 12_000_100n;
  assert.ok(r.watchedSpent <= budget, `watched spent ${r.watchedSpent} <= budget ${budget}`);
  // infra (1 tx, outside the budget), then 4 watched tx = 4.8 XLM; a 5th would pass 5 XLM.
  assert.equal(r.extended.length, 5);
  assert.equal(r.watchedSpent, 4n * declared);
  assert.equal(r.spent, 5n * declared);
  assert.equal(r.overBudget.length, 200 - 100);
  assert.equal(logs.filter((m) => m.startsWith("ttl: rent budget reached")).length, 1);
  const groupOf = new Map(entries.map((e) => [e.label, e.group]));
  assert.ok(r.extended[0]!.labels.every((x) => groupOf.get(x) === "infra"));

  // A budget below even the infra transaction still keeps infra alive.
  const w2 = world(5, 0);
  w2.l.hooks.resourceFee = () => 10_000_000n;
  const e2 = await dependencyEntries(w2.l.chain(), w2.deps);
  const r2 = await maintainTtl(w2.l.chain(), kp, e2, () => {}, { rentBudget: 1n });
  assert.equal(r2.extended.length, 1);
  assert.ok(r2.extended[0]!.labels.every((x) => e2.find((e) => e.label === x)!.group === "infra"));
  assert.equal(r2.overBudget.length, 10);
});

test("B1d: an archived watched entry is not restored past the budget", async () => {
  const { l, goods, deps } = world(3, 0);
  for (const a of goods) l.put(registrationKey(GUARD, a), {}, LATEST - 1); // archived
  l.hooks.resourceFee = () => 30_000_000n;
  const entries = await dependencyEntries(l.chain(), deps);
  const r = await maintainTtl(l.chain(), kp, entries, () => {}, { rentBudget: 50_000_000n });
  // Infra goes first (one extend, outside the budget); then one restore fits (3.6 XLM declared); a second would pass 5 XLM.
  assert.equal(l.sent[0]!.kind, "extend");
  assert.equal(r.restored.length, 1);
  // The two not restored, and the restored one, whose extend is the next watched tx.
  assert.equal(r.overBudget.filter((x) => x.startsWith("registration")).length, 3);
  assert.ok(r.watchedSpent <= 50_000_000n);
});

// ---------- C1: watched entries are extended only within 30 days of expiry, lowest live_until first ----------

/** A distinct contract id for any n (cid only spans one byte). */
const many = (n: number): string => {
  const b = Buffer.alloc(32, 7);
  b.writeUInt32BE(n, 0);
  return StrKey.encodeContract(b);
};
const MAX_LIVE = LATEST + MAX_ENTRY_TTL - 1;

/** The world, plus `n` sybil accounts of our wasm whose instance and registration live until `liveUntil`. */
function sybilWorld(n: number, liveUntil: number) {
  const w = world(0, 0);
  const sybils = Array.from({ length: n }, (_, i) => many(i));
  for (const a of sybils) {
    w.l.contract(a, OURS, liveUntil);
    w.l.registration(GUARD, a, liveUntil);
  }
  w.deps.registrations.push(...sybils.map((account) => ({ guard: GUARD, account })));
  return { ...w, sybils };
}

test("C1: 1,000 sybil registrations at the max TTL cost the keeper nothing", async () => {
  assert.equal(WATCHED_EXTEND_WITHIN_LEDGERS, 30 * LEDGERS_PER_DAY);
  const { l, deps, sybils } = sybilWorld(1_000, MAX_LIVE);
  const entries = await dependencyEntries(l.chain(), deps);
  assert.equal(entries.filter((e) => e.group === "watched").length, 2_000, "all ours, all watched");
  const logs: string[] = [];
  const r = await maintainTtl(l.chain(), kp, entries, (m) => logs.push(m));
  assert.equal(r.watchedSpent, 0n);
  assert.equal(r.overBudget.length, 0);
  const watchedKeys = new Set(entries.filter((e) => e.group === "watched").map((e) => b64(e.key)));
  assert.ok(l.sent.every((s) => s.keys.every((k) => !watchedKeys.has(k))), "no transaction touches a sybil entry");
  assert.equal(l.sent.length, 1, "only the infra extend");
  assert.equal(l.liveUntil(instanceKey(sybils[0]!)), MAX_LIVE);
  assert.match(logs.at(-1)!, /2000 not due/);

  // Still nothing at 31 days left; at 29 days each is due.
  const at31 = sybilWorld(3, LATEST + 31 * LEDGERS_PER_DAY);
  const r31 = await maintainTtl(at31.l.chain(), kp, await dependencyEntries(at31.l.chain(), at31.deps), () => {});
  assert.equal(r31.watchedSpent, 0n);
  const at29 = sybilWorld(3, LATEST + 29 * LEDGERS_PER_DAY);
  const r29 = await maintainTtl(at29.l.chain(), kp, await dependencyEntries(at29.l.chain(), at29.deps), () => {});
  assert.equal(r29.extended.at(-1)!.labels.length, 6);
});

test("C1: a real user near expiry is extended first, ahead of sybils registered before it", async () => {
  // 300 sybils at 20 days left, registered first; one real user at 2 days left, registered last.
  const { l, deps, sybils } = sybilWorld(300, LATEST + 20 * LEDGERS_PER_DAY);
  const user = many(9_999);
  l.contract(user, OURS, LATEST + 2 * LEDGERS_PER_DAY);
  l.registration(GUARD, user, LATEST + 2 * LEDGERS_PER_DAY + 10);
  deps.registrations.push({ guard: GUARD, account: user });
  const entries = await dependencyEntries(l.chain(), deps);
  assert.equal(entries.at(-1)!.label.includes(user.slice(0, 8)), true, "the user is last in insertion order");
  // Room for one watched transaction only: 1 XLM a transaction, 1.5 XLM budget.
  l.hooks.resourceFee = () => 10_000_000n;
  const r = await maintainTtl(l.chain(), kp, entries, () => {}, { rentBudget: 15_000_000n });
  const watched = r.extended.filter((x) => x.labels.some((lb) => lb.startsWith("account") || lb.startsWith("registration")));
  assert.equal(watched.length, 1);
  assert.deepEqual(watched[0]!.labels.slice(0, 2), [`account ${user.slice(0, 8)} instance`, `registration ${user.slice(0, 8)} @ guard ${GUARD.slice(0, 8)}`]);
  assert.equal(l.liveUntil(instanceKey(user)), MAX_LIVE);
  assert.equal(l.liveUntil(registrationKey(GUARD, user)), MAX_LIVE);
  // The rest of that batch are the sybils' entries, also by live_until; the others wait.
  assert.equal(r.overBudget.length, 600 + 2 - 25);
  assert.equal(l.liveUntil(instanceKey(sybils.at(-1)!)), LATEST + 20 * LEDGERS_PER_DAY);
});

// ---------- B7 ----------

const QUOTE = nativeToScVal(
  { amount: 10_000_000n, fee_bps: 25n, hf: 10_400_000n, hf_after: 11_500_000n, max_fee: 25_000n, needed_amount: 10_000_000n, suggested_fee: 22_500n },
  { type: { amount: ["symbol", "i128"], fee_bps: ["symbol", "u32"], hf: ["symbol", "i128"], hf_after: ["symbol", "i128"], max_fee: ["symbol", "i128"], needed_amount: ["symbol", "i128"], suggested_fee: ["symbol", "i128"] } },
);

const fnName = (tx: Transaction): string => {
  const op = tx.operations[0] as unknown as { func?: { value?: { functionName?: { toString(): string } } } };
  return op.func?.value?.functionName?.toString() ?? "";
};

test("B7: prepare restores at most MAX_PREPARE_RESTORES times, then throws NeedsRestore", async () => {
  assert.equal(MAX_PREPARE_RESTORES, 2);
  const l = new FakeLedger(LATEST);
  const archived = instanceKey(cid(50));
  let rescueSims = 0;
  l.hooks.simulate = (kind, _keys, tx) => {
    if (kind !== "invoke") return undefined;
    const base = { id: "1", latestLedger: LATEST, events: [], _parsed: true, minResourceFee: "1000", transactionData: new SorobanDataBuilder() };
    if (fnName(tx) === "quote") return { ...base, result: { retval: QUOTE, auth: [] } };
    rescueSims++;
    // An RPC that keeps asking for a restore, whatever was restored.
    return { ...base, result: { retval: xdr.ScVal.scvVoid(), auth: [] }, restorePreamble: { minResourceFee: "5000", transactionData: new SorobanDataBuilder().setReadWrite([archived]) } };
  };
  const st = { contracts: { guard: GUARD }, users: {}, assets: {} } as never;
  const keeper = new Keeper(l.chain(), st, kp);
  await assert.rejects(keeper.prepare(cid(60), cid(61)), (e: unknown) => e instanceof NeedsRestore && /after 2 restores/.test((e as Error).message));
  assert.equal(l.sent.filter((s) => s.kind === "restore").length, 2);
  assert.equal(rescueSims, 3);
});

test("B7: a restore that fixes the simulation lets prepare go on", async () => {
  const l = new FakeLedger(LATEST);
  let restored = false;
  let rescueSims = 0;
  l.hooks.send = (kind) => {
    if (kind === "restore") restored = true;
  };
  l.hooks.simulate = (kind, _keys, tx) => {
    if (kind !== "invoke") return undefined;
    const base = { id: "1", latestLedger: LATEST, events: [], _parsed: true, minResourceFee: "1000", transactionData: new SorobanDataBuilder() };
    if (fnName(tx) === "quote") return { ...base, result: { retval: QUOTE, auth: [] } };
    rescueSims++;
    if (!restored) return { ...base, result: { retval: xdr.ScVal.scvVoid(), auth: [] }, restorePreamble: { minResourceFee: "5000", transactionData: new SorobanDataBuilder().setReadWrite([instanceKey(cid(50))]) } };
    // After the restore: the recording simulation now fails on auth shape, which is past the restore step.
    return { id: "1", latestLedger: LATEST, events: [], _parsed: true, error: "HostError: past the restore" };
  };
  const st = { contracts: { guard: GUARD }, users: {}, assets: {} } as never;
  const keeper = new Keeper(l.chain(), st, kp);
  await assert.rejects(keeper.prepare(cid(60), cid(61)), /past the restore/);
  assert.equal(l.sent.filter((s) => s.kind === "restore").length, 1);
  assert.equal(rescueSims, 2);
});

/** TtlEntry is exported for callers that build their own lists. */
const _typecheck: TtlEntry = { label: "x", key: instanceKey(GUARD), group: "watched" };
void _typecheck;

test("one due account that cannot be rescued does not hold up the others", async () => {
  // keeper 1 on 2026-12-26: a drill account with a spent reserve (guard NothingToRepay 305) came first
  // in the due list, and its error used to end the run before any other due account was tried
  const done: string[] = [];
  const failures: string[] = [];
  await eachIsolated(
    ["spent", "ok1", "lost-race", "ok2"],
    async (a) => {
      if (a === "spent") throw new Error("prepare spent: GuardError::NothingToRepay (305) from guard");
      if (a === "lost-race") throw new Error("submit lost-race: GuardError::HfAboveTrigger (302) from guard");
      done.push(a);
    },
    (a, e) => failures.push(`${a}: ${(e as Error).message}`),
  );
  assert.deepEqual(done, ["ok1", "ok2"]);
  assert.equal(failures.length, 2);
  assert.match(failures[0]!, /NothingToRepay/);
  // false stops the loop: the subrequest budget ran out
  const seen: string[] = [];
  await eachIsolated(["a", "b", "c"], async (a) => (seen.push(a), a !== "b"), () => assert.fail("nothing fails"));
  assert.deepEqual(seen, ["a", "b"]);
});
