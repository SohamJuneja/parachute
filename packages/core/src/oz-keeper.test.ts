// Keeper support for OpenZeppelin smart accounts protected by the Parachute
// policy (oz.ts), against a fake Chain (fake-chain.ts): discovery and the TTL
// filter accept our account wasm, or a known OZ wasm with the policy's rules,
// and nothing else; the rescuer signs an OZ account's entries with the rule
// ids, reads its pause from the policy, and skips an account it cannot rescue.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import { Address, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, StrKey, type Transaction, xdr } from "@stellar/stellar-sdk";
import { cid, FakeLedger, MAX_ENTRY_TTL } from "./fake-chain.ts";
import { sendAndPoll } from "./chain.ts";
import { ozExtendRules, ozRulesShort, ozRuleTtlEntries } from "./oz-protect.ts";
import { readback } from "./protect.ts";
import { authFor, OZ_BACKOFF_MS, OZ_POLICY_READS_PER_RUN, ourRegistrations, ozPolicyChanged, reviveOzCandidates, runOnce } from "./keeper-run.ts";
import { freshState, OZ_RECHECK_MS } from "./keeper-state.ts";
import { type AccountAuth, accountType, NotProtected, ozAuthPayload, ozContexts, ozRescueRuleIds, type OzRules, ozWasms, policyOf } from "./oz.ts";
import { Keeper } from "./rescuer.ts";
import { codeKey, dependencyEntries, instanceKey, LEDGERS_PER_DAY, maintainTtl, OZ_EXTEND_WITHIN_LEDGERS, ozAccountKey, ozRuleCheck, ozRuleEntry, registrationKey, WATCHED_EXTEND_WITHIN_LEDGERS } from "./ttl.ts";

const OURS = "aa".repeat(32);
const OZ = "0c".repeat(32);
const HOSTILE = "ee".repeat(32);
const GUARD = cid(1);
const POOL = cid(2);
const PUSD = cid(3);
const POLICY = cid(4);
const DELEGATE = cid(5);
const PARACHUTE = cid(10);
const OZ_WITH = cid(11);
const OZ_WITHOUT = cid(12);
const STRANGER = cid(13);
const LATEST = 1_000_000;
const SOON = LATEST + 50_000;
const RULES: OzRules = { pool: 1, debt: 2 };
const kp = Keypair.random();

const D = LEDGERS_PER_DAY;
/** Past the 30-day threshold (WATCHED_EXTEND_WITHIN_LEDGERS), as /protect leaves the rule entries on install. */
const FAR = LATEST + 40 * D;

/** A ContextRuleEntry ledger entry value (OZ v0.8.0 storage.rs) for a CallContract(`contract`) rule. */
const ruleEntry = (contract: string, signers: number[] = [], policies: number[] = [0]) =>
  ({
    contractData: {
      val: nativeToScVal(
        { context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CallContract"), new Address(contract).toScVal()]), name: "parachute", policy_ids: policies, signer_ids: signers, valid_until: null },
        { type: { context_type: ["symbol"], name: ["symbol", "string"], policy_ids: ["symbol", "u32"], signer_ids: ["symbol", "u32"], valid_until: ["symbol"] } },
      ),
    },
  }) as unknown;
/** A PolicyEntry { policy, count } ledger entry value. */
const policyEntry = (policy: string) =>
  ({ contractData: { val: nativeToScVal({ count: 2, policy: new Address(policy).toScVal() }, { type: { count: ["symbol", "u32"], policy: ["symbol"] } }) } }) as unknown;
/** The policy's AccountState { pool_rule, debt_rule, paused } value (contracts/oz/policy); an unset rule is None (void). */
const accountState = (pool: number | null, debt: number | null, paused = false) =>
  ({
    contractData: {
      val: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("debt_rule"), val: debt === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(debt) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("paused"), val: xdr.ScVal.scvBool(paused) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("pool_rule"), val: pool === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(pool) }),
      ]),
    },
  }) as unknown;

/**
 * The Parachute rules on an OZ account in `l`, as /protect and drill:oz leave them: its instance (the OZ wasm),
 * CallContract(pool) and CallContract(PUSD) with no signers and policy 0, and PolicyData(0) naming the policy.
 * `signers`, `policies` (on the pool rule) and `policy` (what PolicyData(0) names) attach what a stranger might.
 */
function ozInstall(l: FakeLedger, acct: string, o: { rules?: OzRules; liveUntil?: number; signers?: number[]; policies?: number[]; policy?: string } = {}) {
  const r = o.rules ?? RULES;
  const live = o.liveUntil ?? FAR;
  l.contract(acct, OZ, FAR);
  l.put(ozAccountKey(acct, "ContextRuleData", r.pool), ruleEntry(POOL, o.signers, o.policies), live);
  l.put(ozAccountKey(acct, "ContextRuleData", r.debt), ruleEntry(PUSD), live);
  for (const id of new Set([0, ...(o.policies ?? [])])) l.put(ozAccountKey(acct, "PolicyData", id), policyEntry(id === 0 ? (o.policy ?? POLICY) : cid(66)), live);
}

const fnName = (tx: Transaction): string => {
  const op = tx.operations[0] as unknown as { func?: { value?: { functionName?: { toString(): string } } } };
  return op.func?.value?.functionName?.toString() ?? "";
};
const callArgs = (tx: Transaction): xdr.ScVal[] => (tx.operations[0] as unknown as { func: { value: { args: xdr.ScVal[] } } }).func.value.args;
const callee = (tx: Transaction): string => Address.fromScAddress((tx.operations[0] as unknown as { func: { value: { contractAddress: xdr.ScAddress } } }).func.value.contractAddress).toString();
const base = () => ({ id: "1", latestLedger: LATEST, events: [], _parsed: true, minResourceFee: "1000", transactionData: new SorobanDataBuilder() });
const ok = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = []) => ({ ...base(), result: { retval, auth } });

/** The policy's rules(account) as the contract answers it: Ok(RuleIds { pool, debt }), or PolicyError::NotInstalled (701) until both rules have the policy. */
const rulesSim = (r: OzRules | undefined) =>
  r ? ok(nativeToScVal({ debt: r.debt, pool: r.pool }, { type: { debt: ["symbol", "u32"], pool: ["symbol", "u32"] } })) : { ...base(), error: "HostError: Error(Contract, #701)" };

/** A ledger with the four registered accounts; `installed` says which OZ accounts the policy reports rules for. */
function world(installed = new Set([OZ_WITH])) {
  const l = new FakeLedger(LATEST);
  for (const [a, w] of [[PARACHUTE, OURS], [OZ_WITH, OZ], [OZ_WITHOUT, OZ], [STRANGER, HOSTILE]] as const) {
    l.contract(a, w, SOON);
    l.registration(GUARD, a, SOON);
  }
  const reads: string[] = [];
  l.hooks.simulate = (kind, _keys, tx) => {
    if (kind !== "invoke") return undefined;
    if (callee(tx) === POLICY && fnName(tx) === "rules") {
      const a = scValToNative(callArgs(tx)[0]!) as string;
      reads.push(a);
      return rulesSim(installed.has(a) ? RULES : undefined);
    }
    return undefined;
  };
  return { l, reads };
}

const st = { contracts: { guard: GUARD, pool: POOL, oz_policy: POLICY }, assets: { pusd: { code: "PUSD", sac: PUSD }, xlm: { code: "XLM", sac: cid(6) } }, users: {}, wasm: { account: OURS, oz_account: OZ } } as never;

function discover(l: FakeLedger, s = freshState({ guard: GUARD, keeper: kp.publicKey(), pool: POOL, network: "test" }), now = 0, withPolicy = true) {
  const keeper = new Keeper(l.chain(), st, kp);
  const ozRules = withPolicy ? (a: string) => keeper.ozRules(a, POLICY).catch((e: unknown) => (e instanceof NotProtected ? undefined : Promise.reject(e))) : undefined;
  const found = Object.fromEntries([PARACHUTE, OZ_WITH, OZ_WITHOUT, STRANGER].map((a) => [a, { trigger: "1", target: "2", cap: "3" }]));
  for (const a of Object.keys(found)) s.candidates[a] = 1;
  const logs: string[] = [];
  let takes = 0;
  return {
    s,
    logs,
    takes: () => takes,
    run: () => ourRegistrations(l.chain(), s, found, { accountWasm: OURS, ozWasm: new Set([OZ]), ozRules, now }, (m) => logs.push(m), (n = 1) => (takes += n)),
  };
}

test("deployment: the OZ wasm is wasm.oz_account and the policy contracts.oz_policy", () => {
  assert.deepEqual([...ozWasms(st)], [OZ]);
  assert.equal(policyOf(st), POLICY);
  assert.deepEqual([...ozWasms({ wasm: { account: OURS } } as never)], [], "no OZ wasm: OZ support is off");
  assert.equal(policyOf({ contracts: { oz_policy: "" } } as never), undefined);
});

test("accountType: our wasm, a known OZ wasm, anything else", () => {
  const oz = new Set([OZ]);
  assert.equal(accountType(OURS, OURS, oz), "parachute");
  assert.equal(accountType(OZ, OURS, oz), "oz");
  assert.equal(accountType(HOSTILE, OURS, oz), "unknown");
  assert.equal(accountType(null, OURS, oz), "unknown", "a built-in executable (a SAC)");
  assert.equal(accountType(undefined, OURS, oz), "unknown", "not read yet");
  assert.equal(accountType(OZ, OURS, new Set()), "unknown", "no OZ wasm configured: OZ support is off");
});

test("discovery: our account and an OZ account with the policy are watched; an OZ account without it and a stranger are not", async () => {
  const { l, reads } = world();
  const d = discover(l);
  const ok1 = await d.run();
  assert.deepEqual(Object.keys(ok1).sort(), [PARACHUTE, OZ_WITH].sort());
  assert.deepEqual(d.s.ozRules, { [OZ_WITH]: RULES });
  assert.deepEqual(reads.sort(), [OZ_WITH, OZ_WITHOUT].sort(), "the policy is read for OZ accounts only");
  // The OZ account without the policy stays a candidate (read again later); the stranger is dropped for good.
  assert.equal(d.s.candidates[OZ_WITHOUT], 1);
  assert.equal(d.s.candidates[STRANGER], undefined);
  assert.equal(d.s.ozChecked?.[OZ_WITHOUT], 0);
  assert.equal(d.logs.filter((m) => m.includes(OZ_WITHOUT)).length, 1);
  assert.match(d.logs.find((m) => m.includes(OZ_WITHOUT))!, /not watching .*OpenZeppelin smart-account wasm, but the Parachute policy reports no rules/);
  assert.match(d.logs.find((m) => m.includes(STRANGER))!, /ignoring registered account .* wasm eeeeeeee, not our account wasm aaaaaaaa/);
  assert.match(d.logs.find((m) => m.includes(OZ_WITH))!, /watching OpenZeppelin smart account .*rules 1 \(pool\) and 2 \(debt asset\)/);
  assert.equal(d.takes(), 1 + 2 * 2, "one instance batch, and a read() (getAccount, simulation) per OZ account");
});

test("discovery: an OZ account without the policy is read again only after a day, and logged once", async () => {
  const installed = new Set([OZ_WITH]);
  const { l, reads } = world(installed);
  const d = discover(l);
  await d.run();
  const readsAfterFirst = reads.length;
  // Same day: no policy read for either OZ account (the accepted one is kept from s.ozRules), no new log line.
  const again = await d.run();
  assert.deepEqual(Object.keys(again).sort(), [PARACHUTE, OZ_WITH].sort());
  assert.equal(reads.length, readsAfterFirst, "no policy reads within a day");
  assert.equal(d.logs.filter((m) => m.includes(OZ_WITHOUT)).length, 1);
  // A day later, still no rules: read once more, still logged once.
  const later = discover(l, d.s, OZ_RECHECK_MS);
  await later.run();
  assert.equal(reads.length, readsAfterFirst + 1);
  assert.equal(later.logs.filter((m) => m.includes(OZ_WITHOUT)).length, 0);
  // Its owner installs the policy: the next check (another day on) watches it.
  installed.add(OZ_WITHOUT);
  const after = await discover(l, d.s, 2 * OZ_RECHECK_MS).run();
  assert.ok(OZ_WITHOUT in after);
  assert.deepEqual(d.s.ozRules?.[OZ_WITHOUT], RULES);
});

test("discovery: a guard pair with no policy watches no OZ account, and a failed policy read does not fail the run", async () => {
  const { l } = world();
  const d = discover(l, undefined, 0, false);
  const r = await d.run();
  assert.deepEqual(Object.keys(r), [PARACHUTE]);
  assert.equal(d.logs.filter((m) => /this guard pair has no Parachute policy/.test(m)).length, 2);
  await d.run();
  assert.equal(d.logs.filter((m) => /this guard pair has no Parachute policy/.test(m)).length, 2, "logged once each");

  const w = world();
  w.l.hooks.simulate = (kind, _k, tx) => (kind === "invoke" && fnName(tx) === "rules" ? { ...base(), error: "HostError: injected RPC trouble" } : undefined);
  const d2 = discover(w.l);
  const r2 = await d2.run();
  assert.deepEqual(Object.keys(r2), [PARACHUTE], "OZ accounts left for the next run");
  assert.equal(d2.s.ozChecked?.[OZ_WITH], undefined, "not marked as checked");
  assert.ok(d2.logs.some((m) => /reading the Parachute policy failed, trying again next run/.test(m)));
});

test("authFor: the delegate wrap for our account, the policy for an accepted OZ account, nothing for the rest", () => {
  const s = { wasm: { [PARACHUTE]: OURS, [OZ_WITH]: OZ, [OZ_WITHOUT]: OZ, [STRANGER]: HOSTILE }, ozRules: { [OZ_WITH]: RULES } };
  const oz = new Set([OZ]);
  assert.deepEqual(authFor(s, PARACHUTE, OURS, DELEGATE, POLICY, oz), { type: "parachute", delegate: DELEGATE });
  assert.deepEqual(authFor(s, OZ_WITH, OURS, DELEGATE, POLICY, oz), { type: "oz", policy: POLICY });
  assert.equal(authFor(s, OZ_WITHOUT, OURS, DELEGATE, POLICY, oz), undefined);
  assert.equal(authFor(s, STRANGER, OURS, DELEGATE, POLICY, oz), undefined);
  assert.equal(authFor(s, OZ_WITH, OURS, DELEGATE, undefined, oz), undefined, "no policy for this guard pair");
  assert.equal(authFor(s, cid(99), OURS, DELEGATE, POLICY, oz), undefined, "never read");
});

const ozDep = (account: string, rules: OzRules = RULES) => ({ account, policy: POLICY, rules, pool: POOL, debt: PUSD });

test("TTL: an accepted OZ account is watched within the rent rules; one without the policy is left out and logged once", async () => {
  const { l } = world();
  l.contract(GUARD, "11".repeat(32), SOON);
  l.put(codeKey(OURS), {}, SOON);
  l.put(codeKey(OZ), {}, SOON);
  ozInstall(l, OZ_WITH);
  l.put(registrationKey(POLICY, OZ_WITH), {}, SOON);
  const deps = {
    contracts: [{ label: "guard", id: GUARD }],
    registrations: [PARACHUTE, OZ_WITH, OZ_WITHOUT, STRANGER].map((account) => ({ guard: GUARD, account })),
    accountWasm: OURS,
    ozWasm: [OZ],
    ozAccounts: [ozDep(OZ_WITH)],
  };
  const logs: string[] = [];
  const logged = new Set<string>();
  const entries = await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m), logged });
  const byKey = new Map(entries.map((e) => [e.key.toXDR("base64"), e]));
  const has = (k: xdr.LedgerKey) => byKey.get(k.toXDR("base64"));
  assert.equal(has(instanceKey(OZ_WITH))?.group, "watched");
  assert.equal(has(registrationKey(GUARD, OZ_WITH))?.group, "watched");
  assert.equal(has(codeKey(OZ))?.group, "infra", "the OZ code an accepted account runs");
  // What only the rescue reads, and OZ extends only when read: the policy's state and the account's rule entries.
  assert.equal(has(registrationKey(POLICY, OZ_WITH))?.group, "watched", "the policy's Key::Account(account)");
  for (const id of [RULES.pool, RULES.debt]) assert.equal(has(ozAccountKey(OZ_WITH, "ContextRuleData", id))?.group, "watched", `rule ${id}`);
  assert.equal(has(ozAccountKey(OZ_WITH, "PolicyData", 0))?.group, "watched", "the policy entry both rules name, once");
  assert.equal(entries.filter((e) => /OZ account .* policy 0/.test(e.label)).length, 1);
  for (const a of [OZ_WITHOUT, STRANGER]) {
    assert.equal(has(instanceKey(a)), undefined);
    assert.equal(has(registrationKey(GUARD, a)), undefined);
  }
  assert.match(logs.find((m) => m.includes(OZ_WITHOUT))!, /OpenZeppelin smart-account wasm 0c0c0c0c, but discovery has not seen the Parachute policy's rules/);
  await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m), logged });
  assert.equal(logs.filter((m) => m.includes(OZ_WITHOUT)).length, 1, "logged once across passes");

  // No accepted OZ account: no OZ code or OZ entry is kept alive either.
  const none = await dependencyEntries(l.chain(), { ...deps, ozAccounts: [] }, { log: () => {} });
  assert.equal(none.find((e) => e.key.toXDR("base64") === codeKey(OZ).toXDR("base64")), undefined);
  assert.equal(none.filter((e) => /OZ account|policy state/.test(e.label)).length, 0);
});

test("TTL: a new OZ account at 29 days costs the keeper nothing; once its owner extends it past 30 the keeper keeps it alive from there", async () => {
  const l = new FakeLedger(LATEST);
  const young = LATEST + 29 * D;
  ozInstall(l, OZ_WITH, { liveUntil: young });
  l.contract(OZ_WITH, OZ, young);
  l.registration(GUARD, OZ_WITH, young);
  l.put(registrationKey(POLICY, OZ_WITH), {}, young);
  const deps = { contracts: [], registrations: [{ guard: GUARD, account: OZ_WITH }], accountWasm: OURS, ozWasm: [OZ], ozAccounts: [ozDep(OZ_WITH)] };
  const mine = [instanceKey(OZ_WITH), registrationKey(GUARD, OZ_WITH), registrationKey(POLICY, OZ_WITH), ozAccountKey(OZ_WITH, "ContextRuleData", 1), ozAccountKey(OZ_WITH, "ContextRuleData", 2), ozAccountKey(OZ_WITH, "PolicyData", 0)].map((k) => k.toXDR("base64"));
  const touches = () => l.sent.filter((t) => t.keys.some((k) => mine.includes(k)));
  const upkeep = new Set<string>();
  const logs: string[] = [];
  const entries = await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m), ozUpkeep: upkeep });
  assert.equal(entries.filter((e) => mine.includes(e.key.toXDR("base64"))).length, 0, "nothing of it is listed");
  await maintainTtl(l.chain(), kp, entries, () => {});
  assert.equal(touches().length, 0, "no transaction touches its entries");
  assert.match(logs.join("\n"), /not keeping OpenZeppelin smart account .* alive yet: its rule entries live 29\.0 more days, not past 30/);
  assert.equal(upkeep.size, 0);

  // Its owner extends the rules past 30 days (as /protect does on install): admitted.
  ozInstall(l, OZ_WITH, { liveUntil: FAR });
  const admitted = await dependencyEntries(l.chain(), deps, { log: () => {}, ozUpkeep: upkeep });
  assert.ok(upkeep.has(OZ_WITH));
  assert.equal(admitted.filter((e) => mine.includes(e.key.toXDR("base64"))).length, 6);
  // Months later the rules are within 30 days again: still kept, and now the keeper extends them.
  ozInstall(l, OZ_WITH, { liveUntil: LATEST + 10 * D });
  const later = await dependencyEntries(l.chain(), deps, { log: () => {}, ozUpkeep: upkeep });
  await maintainTtl(l.chain(), kp, later, () => {});
  assert.ok(touches().some((t) => t.kind === "extend" && t.keys.includes(ozAccountKey(OZ_WITH, "ContextRuleData", 1).toXDR("base64"))));
});

test("ozExtendRules: a new OZ account's rules and policy entry end at the network maximum, past 30 days, and the keeper then keeps them alive", async () => {
  const l = new FakeLedger(LATEST);
  // As OZ leaves them: written at the minimum TTL and extended to 30 days at most when read (29 days left here).
  const young = LATEST + 29 * D;
  ozInstall(l, OZ_WITH, { liveUntil: young });
  l.registration(GUARD, OZ_WITH, young);
  l.put(registrationKey(POLICY, OZ_WITH), {}, young);
  const c = l.chain();
  const before = await ozRuleTtlEntries(c, OZ_WITH, RULES);
  assert.equal(before.liveUntil, young);
  assert.equal(ozRulesShort({ rulesLive: before } as never), true);
  const want = [ozAccountKey(OZ_WITH, "ContextRuleData", 1), ozAccountKey(OZ_WITH, "ContextRuleData", 2), ozAccountKey(OZ_WITH, "PolicyData", 0)].map((k) => k.toXDR("base64"));
  assert.deepEqual(before.keys.map((k) => k.toXDR("base64")), want);

  const owner = Keypair.random();
  const tx = await ozExtendRules(c, owner.publicKey(), OZ_WITH, RULES);
  assert.equal(tx.source, owner.publicKey(), "the owner pays");
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0]!.type, "extendFootprintTtl");
  assert.equal((tx.operations[0] as unknown as { extendTo: number }).extendTo, MAX_ENTRY_TTL - 1);
  const rb = readback(tx, st, { [OZ_WITH]: "your smart account" });
  assert.equal(rb.auths.length, 0, "nothing to authorize");
  assert.match(rb.calls[0]!, /^extend the rent of your smart account ContextRuleData\(1\), your smart account ContextRuleData\(2\), your smart account PolicyData\(0\) to 3,110,399 ledgers past the ledger it lands in \(about 180 days\)/);
  tx.sign(owner);
  await sendAndPoll(c, tx, "extend the Parachute rules");
  const sent = l.sent.at(-1)!;
  assert.equal(sent.kind, "extend");
  assert.deepEqual([...sent.keys].sort(), [...want].sort(), "exactly the two rules and their PolicyData");

  const after = await ozRuleTtlEntries(c, OZ_WITH, RULES);
  assert.equal(after.liveUntil, LATEST + MAX_ENTRY_TTL - 1);
  assert.ok(after.liveUntil - after.latestLedger > WATCHED_EXTEND_WITHIN_LEDGERS, "past 30 days");
  assert.equal(ozRulesShort({ rulesLive: after } as never), false);
  const upkeep = new Set<string>();
  await dependencyEntries(c, { contracts: [], registrations: [{ guard: GUARD, account: OZ_WITH }], accountWasm: OURS, ozWasm: [OZ], ozAccounts: [ozDep(OZ_WITH)] }, { log: () => {}, ozUpkeep: upkeep });
  assert.ok(upkeep.has(OZ_WITH), "admitted to TTL upkeep");
});

test("ozRulesShort: at exactly 30 days the keeper would not admit the rules yet; one ledger more, it would", () => {
  const at = (left: number) => ozRulesShort({ rulesLive: { latestLedger: LATEST, liveUntil: LATEST + left } } as never);
  assert.equal(at(WATCHED_EXTEND_WITHIN_LEDGERS), true);
  assert.equal(at(WATCHED_EXTEND_WITHIN_LEDGERS + 1), false);
  assert.equal(ozRulesShort({ rulesLive: null } as never), false, "no rules yet: nothing to extend");
});

test("TTL: each pass reads the rule ids again, so rotated rules are the ones watched", async () => {
  const l = new FakeLedger(LATEST);
  const rotated = { pool: 3, debt: 4 };
  ozInstall(l, OZ_WITH, { rules: rotated });
  l.registration(GUARD, OZ_WITH, FAR);
  const deps = { contracts: [], registrations: [{ guard: GUARD, account: OZ_WITH }], accountWasm: OURS, ozWasm: [OZ], ozAccounts: [ozDep(OZ_WITH, RULES)] };
  const reads: string[] = [];
  const entries = await dependencyEntries(l.chain(), deps, {
    log: () => {},
    ozRules: async (policy, account) => {
      reads.push(`${policy}:${account}`);
      return rotated;
    },
  });
  assert.deepEqual(reads, [`${POLICY}:${OZ_WITH}`]);
  const labels = entries.filter((e) => e.label.startsWith("OZ account")).map((e) => e.label.replace(/^OZ account \w+ /, ""));
  assert.deepEqual(labels, ["rule 3", "rule 4", "policy 0"]);
  // With the ids discovery saved (1 and 2), the rules are not found and nothing of the account is kept.
  const logs: string[] = [];
  const stale = await dependencyEntries(l.chain(), deps, { log: (m) => logs.push(m) });
  assert.equal(stale.filter((e) => e.label.includes(OZ_WITH.slice(0, 8))).length, 0);
  assert.match(logs.join("\n"), /its pool rule 1 was not found/);
  // The policy reports no rules any more: nothing kept.
  const gone = await dependencyEntries(l.chain(), deps, { log: () => {}, ozRules: async () => undefined });
  assert.equal(gone.filter((e) => e.label.includes(OZ_WITH.slice(0, 8))).length, 0);
});

test("TTL and rescue: an OZ account with a signer or another policy on its rules is not kept and not rescued", async () => {
  const cases: [string, Parameters<typeof ozInstall>[2], RegExp][] = [
    ["a signer", { signers: [5] }, /pool rule 1 has 1 signer\(s\); the Parachute rules have none/],
    ["a second policy", { policies: [0, 7] }, /pool rule 1 has 2 policies; the Parachute rules have only the Parachute policy/],
    ["another policy in its place", { policy: cid(66) }, /its rules name policy \w+, not the Parachute policy/],
  ];
  for (const [what, o, why] of cases) {
    const l = new FakeLedger(LATEST);
    ozInstall(l, OZ_WITH, o);
    l.registration(GUARD, OZ_WITH, FAR);
    const logs: string[] = [];
    const entries = await dependencyEntries(l.chain(), { contracts: [], registrations: [{ guard: GUARD, account: OZ_WITH }], accountWasm: OURS, ozWasm: [OZ], ozAccounts: [ozDep(OZ_WITH)] }, { log: (m) => logs.push(m) });
    assert.equal(entries.filter((e) => e.group === "watched").length, 0, what);
    assert.match(logs.join("\n"), why, what);
    const check = await ozRuleCheck(l.chain(), { ...ozDep(OZ_WITH), ozWasm: new Set([OZ]) });
    assert.equal(check.ok, false, what);
  }
  assert.equal(ozRuleEntry({}), undefined, "not a contract data entry");
});

// ---------- the rescuer ----------

const QUOTE = nativeToScVal(
  { amount: 10_000_000n, fee_bps: 25n, hf: 10_400_000n, hf_after: 11_500_000n, max_fee: 25_000n, needed_amount: 10_000_000n, suggested_fee: 22_500n },
  { type: { amount: ["symbol", "i128"], fee_bps: ["symbol", "u32"], hf: ["symbol", "i128"], hf_after: ["symbol", "i128"], max_fee: ["symbol", "i128"], needed_amount: ["symbol", "i128"], suggested_fee: ["symbol", "i128"] } },
);

const inv = (contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
    subInvocations: subs,
  });
const recorded = (acct: string, root: xdr.SorobanAuthorizedInvocation) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(acct).toScAddress(), nonce: xdr.Int64.fromString("7"), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: root,
  });

/** The account's two recorded entries for guard.rescue (the spike's tx b477063d): [pool.submit -> PUSD.transfer(account, pool)] and [PUSD.transfer(account, keeper, fee)]. */
function rescueEntries(acct: string) {
  const a = new Address(acct).toScVal();
  const submit = inv(POOL, "submit", [a, a, a, xdr.ScVal.scvVec([])], [inv(PUSD, "transfer", [a, new Address(POOL).toScVal(), nativeToScVal(10_000_000n, { type: "i128" })])]);
  const fee = inv(PUSD, "transfer", [a, new Address(kp.publicKey()).toScVal(), nativeToScVal(22_500n, { type: "i128" })]);
  return [recorded(acct, submit), recorded(acct, fee)];
}

/** A ledger whose RPC answers a rescue of `acct`: the quote, the policy's rules and pause, the recording and enforce simulations. */
function rescueWorld(acct: string, o: { rules?: OzRules; policyPaused?: boolean; accountPaused?: boolean } = {}) {
  const l = new FakeLedger(LATEST);
  if (o.rules) ozInstall(l, acct, { rules: o.rules });
  const calls: string[] = [];
  let enforced: xdr.SorobanAuthorizationEntry[] | undefined;
  l.hooks.simulate = (kind, _keys, tx) => {
    if (kind !== "invoke") return undefined;
    const fn = fnName(tx);
    calls.push(`${callee(tx) === POLICY ? "policy" : callee(tx) === acct ? "account" : callee(tx) === GUARD ? "guard" : callee(tx)}.${fn}`);
    if (fn === "quote") return ok(QUOTE);
    if (fn === "rules") return rulesSim(o.rules);
    if (fn === "paused") return ok(xdr.ScVal.scvBool(callee(tx) === POLICY ? !!o.policyPaused : !!o.accountPaused));
    if (fn === "rescue") {
      const auth = (tx.operations[0] as unknown as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
      if (auth.length === 0) return ok(xdr.ScVal.scvVoid(), rescueEntries(acct)); // recording
      enforced = auth;
      return ok(xdr.ScVal.scvVoid(), auth);
    }
    return undefined;
  };
  const keeper = new Keeper(l.chain(), st, kp);
  return { l, keeper, calls, enforced: () => enforced };
}

const sigOf = (e: xdr.SorobanAuthorizationEntry): xdr.ScVal => (e.credentials.value as xdr.SorobanAddressCredentials).signature;
const OZ_AUTH: AccountAuth = { type: "oz", policy: POLICY };

test("rule ids follow the host's context order: [pool, PUSD] then [PUSD]", () => {
  const [e1, e2] = rescueEntries(OZ_WITH);
  assert.deepEqual(ozContexts(e1!.rootInvocation), [POOL, PUSD]);
  assert.deepEqual(ozRescueRuleIds(e1!, RULES, POOL), [1, 2]);
  assert.deepEqual(ozRescueRuleIds(e2!, RULES, POOL), [2]);
});

test("rescuer: an OZ account's entries carry AuthPayload with the policy's rule ids and no signers, not the delegate wrap", async () => {
  const w = rescueWorld(OZ_WITH, { rules: RULES });
  const p = await w.keeper.prepare(OZ_WITH, OZ_AUTH);
  assert.equal(p.amount, 10_000_000n);
  const auth = w.enforced()!;
  assert.equal(auth.length, 2);
  const want = [ozAuthPayload([], [1, 2]), ozAuthPayload([], [2])].map((v) => v.toXDR("base64"));
  assert.deepEqual(auth.map((e) => sigOf(e).toXDR("base64")), want);
  for (const e of auth) {
    assert.equal(e.credentials.type, "sorobanCredentialsAddress", "the account's own credentials, no delegates attached");
    assert.equal((e.credentials.value as xdr.SorobanAddressCredentials).signatureExpirationLedger, LATEST + 60);
  }
  assert.deepEqual(scValToNative(sigOf(auth[0]!)), { context_rule_ids: [1, 2], signers: {} });
  assert.ok(w.calls.includes("policy.rules"), "the rule ids are read fresh at prepare");
  assert.ok(!w.calls.includes("account.paused"));
});

test("rescuer: a Parachute account keeps the CAP-71 delegate wrap", async () => {
  const w = rescueWorld(PARACHUTE);
  await w.keeper.prepare(PARACHUTE, DELEGATE);
  const auth = w.enforced()!;
  assert.equal(auth.length, 2);
  for (const e of auth) assert.notEqual(e.credentials.type, "sorobanCredentialsAddress", "delegated credentials");
  assert.ok(!w.calls.includes("policy.rules"));
});

test("rescuer: an OZ account whose policy reports NotInstalled (701) is NotProtected, and nothing is simulated or sent past that", async () => {
  const w = rescueWorld(OZ_WITHOUT);
  await assert.rejects(w.keeper.prepare(OZ_WITHOUT, OZ_AUTH), (e: unknown) => e instanceof NotProtected);
  assert.deepEqual(w.calls, ["policy.rules"]);
  assert.equal(w.l.sent.length, 0);
});

test("rescuer: pause comes from the policy for an OZ account, from the account for ours", async () => {
  const oz = rescueWorld(OZ_WITH, { rules: RULES, policyPaused: true, accountPaused: false });
  assert.equal(await oz.keeper.paused(OZ_WITH, OZ_AUTH), true);
  assert.deepEqual(oz.calls, ["policy.paused"]);
  const ours = rescueWorld(PARACHUTE, { policyPaused: true, accountPaused: false });
  assert.equal(await ours.keeper.paused(PARACHUTE, DELEGATE), false);
  assert.deepEqual(ours.calls, ["account.paused"]);
  assert.equal(await ours.keeper.paused(PARACHUTE), false, "no auth given: the account's own pause, as before");
  // A policy read that fails counts as not paused: the rescue's own simulation then decides.
  const broken = rescueWorld(OZ_WITH, { rules: RULES });
  broken.l.hooks.simulate = () => ({ ...base(), error: "HostError: no such function" });
  assert.equal(await broken.keeper.paused(OZ_WITH, OZ_AUTH), false);
});

test("rescuer: a pass skips an OZ account whose policy reports no rules, and does not throw", async () => {
  const w = rescueWorld(OZ_WITHOUT);
  const guardReads: Record<string, unknown> = {
    account_config: nativeToScVal({ cap: 1n, target: 11_500_000n, trigger: 10_500_000n }, { type: { cap: ["symbol", "i128"], target: ["symbol", "i128"], trigger: ["symbol", "i128"] } }),
    health: nativeToScVal(10_400_000n, { type: "i128" }),
  };
  const prev = w.l.hooks.simulate!;
  w.l.hooks.simulate = (kind, keys, tx) => {
    if (kind === "invoke" && callee(tx) === GUARD && fnName(tx) in guardReads) return ok(guardReads[fnName(tx)] as xdr.ScVal);
    if (kind === "invoke" && fnName(tx) === "balance") return ok(nativeToScVal(0n, { type: "i128" })); // the keeper's balances before a rescue
    return prev(kind, keys, tx);
  };
  const logs: string[] = [];
  w.l.logs.length = 0;
  const done = await w.keeper.pass([{ name: "oz", account: OZ_WITHOUT, delegate: null, auth: OZ_AUTH }]);
  logs.push(...w.l.logs);
  assert.equal(done.length, 0);
  assert.ok(logs.some((m) => /oz: skipped: the Parachute policy .* reports no rules/.test(m)), logs.join("\n"));
  assert.equal(w.l.sent.length, 0);
});

test("reviveOzCandidates: OZ accounts a keeper without OZ support dropped become candidates again, once", () => {
  const s = freshState({ guard: GUARD, keeper: kp.publicKey(), pool: POOL, network: "test" });
  const CHECKED = cid(14);
  s.wasm = { [PARACHUTE]: OURS, [OZ_WITH]: OZ, [OZ_WITHOUT]: OZ, [STRANGER]: HOSTILE, [CHECKED]: OZ };
  s.accounts[PARACHUTE] = { trigger: "1", target: "2", cap: "3", since: 1 };
  s.candidates[OZ_WITHOUT] = 5;
  s.ozChecked = { [CHECKED]: 0 };
  // No OZ wasm configured: nothing, and the one-time step is still to come.
  assert.equal(reviveOzCandidates(s, OURS, new Set(), 7), 0);
  assert.equal(s.ozRevived, undefined);
  assert.equal(reviveOzCandidates(s, OURS, new Set([OZ]), 7), 1);
  assert.deepEqual(s.candidates, { [OZ_WITHOUT]: 5, [OZ_WITH]: 7 }, "only the dropped OZ account; not ours, a stranger, a candidate or one already read");
  delete s.candidates[OZ_WITH];
  assert.equal(reviveOzCandidates(s, OURS, new Set([OZ]), 8), 0, "once per state");
});

test("rescuer: before an OZ rescue the account's code and rules are read again; anything extra and nothing is simulated or sent", async () => {
  for (const [what, setup, why] of [
    ["an extra policy", (l: FakeLedger) => ozInstall(l, OZ_WITH, { policies: [0, 7] }), /has 2 policies/],
    ["a signer", (l: FakeLedger) => ozInstall(l, OZ_WITH, { signers: [9] }), /has 1 signer/],
    ["other code", (l: FakeLedger) => l.contract(OZ_WITH, HOSTILE, FAR), /runs wasm eeeeeeee, not a known OpenZeppelin smart-account wasm/],
  ] as const) {
    const w = rescueWorld(OZ_WITH, { rules: RULES });
    setup(w.l);
    await assert.rejects(w.keeper.prepare(OZ_WITH, OZ_AUTH), (e: unknown) => e instanceof NotProtected && why.test((e as Error).message), what);
    assert.deepEqual(w.calls, ["policy.rules"], `${what}: no quote, no rescue simulation`);
    assert.equal(w.l.sent.length, 0);
  }
});

test("ozPolicyChanged: a new policy id sends the accepted OZ accounts back to the candidates", () => {
  const s = freshState({ guard: GUARD, keeper: kp.publicKey(), pool: POOL, network: "test" });
  s.accounts[OZ_WITH] = { trigger: "1", target: "2", cap: "3", since: 1 };
  s.accounts[PARACHUTE] = { trigger: "1", target: "2", cap: "3", since: 1 };
  s.ozRules = { [OZ_WITH]: RULES };
  s.ozChecked = { [OZ_WITHOUT]: 5 };
  // A state from a keeper that did not record the policy: forgotten too.
  assert.equal(ozPolicyChanged(s, POLICY, 77), 1);
  assert.deepEqual(Object.keys(s.accounts), [PARACHUTE]);
  assert.equal(s.candidates[OZ_WITH], 77);
  assert.deepEqual([s.ozRules, s.ozChecked, s.ozPolicy], [{}, {}, POLICY]);
  assert.equal(ozPolicyChanged(s, POLICY, 78), undefined, "same policy: nothing");
  s.ozRules = { [OZ_WITH]: RULES };
  assert.equal(ozPolicyChanged(s, cid(44), 79), 1, "redeployed");
  assert.equal(s.ozPolicy, cid(44));
});

// ---------- runOnce ----------

const ORACLE = cid(7);
const XLM = cid(6);
const PASS = "Test SDF Network ; September 2015";
const runSt = {
  network: { rpc: "http://fake.invalid", passphrase: PASS },
  contracts: { guard: GUARD, pool: POOL, rescue_delegate: DELEGATE, oz_policy: POLICY, demo_oracle: ORACLE },
  assets: { pusd: { code: "PUSD", sac: PUSD }, xlm: { code: "XLM", sac: XLM } },
  users: {},
  accounts: { admin: cid(81), issuer: cid(82), lender: cid(83) },
  wasm: { account: OURS, oz_account: OZ },
} as never;
const i128s = (o: Record<string, bigint>) => nativeToScVal(o, { type: Object.fromEntries(Object.keys(o).map((k) => [k, ["symbol", "i128"]])) as never });
/** The guard's Key::Account entry with an AccountConfig, as runOnce reads it. */
const configEntry = (a: string) =>
  xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(GUARD).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Account"), new Address(a).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
      val: i128s({ cap: 5_000_000_000n, target: 11_500_000n, trigger: 10_500_000n }),
    }),
  );
const many = (i: number): string => {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(100_000 + i, 0);
  return StrKey.encodeContract(b);
};
const REPORT = i128s({ fee: 22_500n, fee_bps: 25n, hf_after: 11_500_000n, hf_before: 10_400_000n, repaid: 10_000_000n });

/**
 * A ledger and RPC for whole keeper runs: `due` is registered and under its trigger until a rescue lands;
 * `candidates` OZ accounts are registered with the OZ wasm and no Parachute rules (the policy answers 701).
 */
/**
 * `fail`: the diagnostic events of a rescue that fails on chain, or false for one that lands. `fresh`: `due` is only a candidate, last in line,
 * as a restarted keeper finds it. `oneRule`: each candidate installed the policy on one rule only, so it has a Key::Account entry with one rule set.
 */
function runWorld(o: { due: string; oz: boolean; candidates: number; fail?: () => false | xdr.DiagnosticEvent[]; fresh?: boolean; writeMinIntervalS?: number; oneRule?: boolean }) {
  const l = new FakeLedger(LATEST);
  const calls: string[] = [];
  let rescued = false;
  l.contract(o.due, o.oz ? OZ : OURS, FAR);
  l.put(registrationKey(GUARD, o.due), configEntry(o.due), FAR);
  if (o.oz) {
    ozInstall(l, o.due);
    l.put(registrationKey(POLICY, o.due), accountState(RULES.pool, RULES.debt), FAR); // the policy's Key::Account(account), from install on
  }
  const cands = Array.from({ length: o.candidates }, (_, i) => many(i));
  for (const a of cands) {
    l.contract(a, OZ, FAR);
    l.put(registrationKey(GUARD, a), configEntry(a), FAR);
    if (o.oneRule) l.put(registrationKey(POLICY, a), accountState(1, null), FAR);
  }
  l.hooks.simulate = (kind, _keys, tx) => {
    if (kind !== "invoke") return undefined;
    const fn = fnName(tx);
    const arg0 = () => scValToNative(callArgs(tx)[0]!) as string;
    if (fn === "health") return ok(nativeToScVal(arg0() === o.due && !rescued ? 10_400_000n : 20_000_000n, { type: "i128" }));
    if (fn === "rules") {
      calls.push(`rules ${arg0()}`);
      return rulesSim(o.oz && arg0() === o.due ? RULES : undefined);
    }
    if (fn === "paused") return ok(xdr.ScVal.scvBool(false));
    if (fn === "quote") return ok(QUOTE);
    if (fn === "lastprice") return ok(nativeToScVal({ price: callArgs(tx)[0] && JSON.stringify(scValToNative(callArgs(tx)[0]!)).includes(XLM) ? 3_000_000n : 10_000_000n, timestamp: 1n }, { type: { price: ["symbol", "i128"], timestamp: ["symbol", "u64"] } }));
    if (fn === "rescue") {
      const auth = (tx.operations[0] as unknown as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
      if (auth.length === 0) {
        calls.push("rescue: record");
        return ok(xdr.ScVal.scvVoid(), rescueEntries(o.due));
      }
      calls.push("rescue: enforce");
      return ok(xdr.ScVal.scvVoid(), auth);
    }
    return undefined;
  };
  l.hooks.send = (kind) => {
    if (kind === "invoke") calls.push("rescue: send");
  };
  l.hooks.poll = (sent) => {
    const f = o.fail?.();
    if (f) return { status: "FAILED", ledger: LATEST, diagnosticEventsXdr: f };
    rescued = true;
    return { status: "SUCCESS", ledger: LATEST, returnValue: REPORT, resultXdr: { feeCharged: sent.fee } };
  };
  const s0 = freshState({ guard: GUARD, keeper: kp.publicKey(), pool: POOL, network: PASS });
  s0.scan.cursor = "c";
  s0.trustline = true;
  s0.ozPolicy = POLICY;
  if (!o.fresh) {
    s0.accounts[o.due] = { trigger: "10500000", target: "11500000", cap: "5000000000", since: 1 };
    s0.wasm = { [o.due]: o.oz ? OZ : OURS };
    if (o.oz) s0.ozRules = { [o.due]: RULES };
  }
  for (const a of cands) s0.candidates[a] = LATEST;
  if (o.fresh) s0.candidates[o.due] = LATEST;
  const store = new Map<string, string>([[`state:${GUARD}`, JSON.stringify(s0)]]);
  let puts = 0;
  const kv = { get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null), put: async (k: string, v: string) => void (puts++, store.set(k, v)) };
  const events: unknown[] = [];
  let clock = 1_000_000_000_000;
  const logs: string[] = [];
  const run = (budget = 10_000) =>
    runOnce(runSt, kv, kp.secret(), {
      subrequestBudget: budget,
      writeMinIntervalS: o.writeMinIntervalS ?? 0,
      log: (m) => logs.push(m),
      deferToLock: false,
      chain: l.chain(),
      rpc: async (m) => (m === "getEvents" ? { events: events.splice(0), cursor: "c", latestLedger: LATEST } : Promise.reject(new Error(`unexpected ${m}`))),
      now: () => clock,
    }, `state:${GUARD}`);
  return { l, calls, logs, run, events, puts: () => puts, tick: (ms: number) => (clock += ms), state: () => JSON.parse(store.get(`state:${GUARD}`)!) as ReturnType<typeof freshState> };
}

test("runOnce: 500 rule-less OZ candidates do not hold up a due loan: it is rescued first, and policy reads stay under the cap", async () => {
  const w = runWorld({ due: PARACHUTE, oz: false, candidates: 500 });
  const s = await w.run();
  assert.equal(s.status.lastRunOk, true, w.logs.join("\n"));
  const firstRead = w.calls.findIndex((c) => c.startsWith("rules"));
  const sent = w.calls.indexOf("rescue: send");
  assert.ok(sent >= 0 && sent < firstRead, `rescue sent at ${sent}, first policy read at ${firstRead}`);
  const reads = () => w.calls.filter((c) => c.startsWith("rules")).length;
  assert.equal(reads(), OZ_POLICY_READS_PER_RUN);
  assert.equal(Object.keys(s.rescues).length, 1);
  // The next run reads the next ones, never the same account twice in a day.
  await w.run();
  assert.equal(reads(), 2 * OZ_POLICY_READS_PER_RUN);
  assert.equal(new Set(w.calls.filter((c) => c.startsWith("rules"))).size, 2 * OZ_POLICY_READS_PER_RUN);
  assert.equal(Object.keys(w.state().ozChecked ?? {}).length, 2 * OZ_POLICY_READS_PER_RUN);
});

test("runOnce: a run whose budget runs out in the policy reads still rescues and still reports ok", async () => {
  const w = runWorld({ due: PARACHUTE, oz: false, candidates: 500 });
  const s = await w.run(40);
  assert.equal(s.status.lastRunOk, true, w.logs.join("\n"));
  assert.ok(w.calls.includes("rescue: send"));
  const reads = w.calls.filter((c) => c.startsWith("rules")).length;
  assert.ok(reads > 0 && reads < OZ_POLICY_READS_PER_RUN, `reads ${reads}`);
  assert.ok(!w.logs.some((m) => /reading the Parachute policy failed/.test(m)), "a spent budget is not a failed read");
});

test("runOnce: an OZ rescue that fails on chain after a good simulation backs that account off, 1 h then doubling", async () => {
  let fail = true;
  const w = runWorld({ due: OZ_WITH, oz: true, candidates: 0, fail: () => fail && [] });
  const sends = () => w.calls.filter((c) => c === "rescue: send").length;
  const s1 = await w.run();
  assert.equal(sends(), 1);
  assert.equal(s1.status.lastRunOk, false, "the failure is still reported");
  assert.equal(w.state().ozBackoff?.[OZ_WITH]?.ms, OZ_BACKOFF_MS);
  // Half an hour later: no simulation, no send.
  w.tick(OZ_BACKOFF_MS / 2);
  const before = w.calls.length;
  await w.run();
  assert.equal(w.calls.slice(before).filter((c) => c.startsWith("rescue")).length, 0);
  assert.ok(w.logs.some((m) => /its last rescue failed on chain: waiting until/.test(m)));
  // After the hour: tried again, fails again, now 2 h.
  w.tick(OZ_BACKOFF_MS);
  await w.run();
  assert.equal(sends(), 2);
  assert.equal(w.state().ozBackoff?.[OZ_WITH]?.ms, 2 * OZ_BACKOFF_MS);
  // After those 2 h it lands, and the backoff is gone.
  fail = false;
  w.tick(2 * OZ_BACKOFF_MS + 1);
  const s4 = await w.run();
  assert.equal(sends(), 3);
  assert.equal(s4.status.lastRunOk, true, w.logs.join("\n"));
  assert.equal(w.state().ozBackoff?.[OZ_WITH], undefined);
});

// ---------- re-review: 60-day OZ upkeep, race failures, restart order, state writes ----------

test("TTL: an admitted OZ account's rules are extended once within 60 days, so a restarted keeper admits them again", async () => {
  const l = new FakeLedger(LATEST);
  ozInstall(l, OZ_WITH, { liveUntil: LATEST + 45 * D });
  l.registration(GUARD, OZ_WITH, FAR);
  l.registration(GUARD, PARACHUTE, LATEST + 45 * D);
  l.contract(PARACHUTE, OURS, FAR);
  const deps = {
    contracts: [],
    registrations: [OZ_WITH, PARACHUTE].map((account) => ({ guard: GUARD, account })),
    accountWasm: OURS,
    ozWasm: [OZ],
    ozAccounts: [ozDep(OZ_WITH)],
  };
  // A keeper just restarted: nothing admitted yet. 45 days is past 30, so it is admitted.
  const upkeep = new Set<string>();
  const entries = await dependencyEntries(l.chain(), deps, { log: () => {}, ozUpkeep: upkeep });
  assert.ok(upkeep.has(OZ_WITH));
  const rule = ozAccountKey(OZ_WITH, "ContextRuleData", RULES.pool).toXDR("base64");
  const ozRows = entries.filter((e) => /OZ account .* (rule|policy) /.test(e.label));
  assert.equal(ozRows.length, 3);
  for (const e of ozRows) assert.equal(e.within, OZ_EXTEND_WITHIN_LEDGERS, e.label);
  await maintainTtl(l.chain(), kp, entries, () => {});
  const extended = new Set(l.sent.filter((t) => t.kind === "extend").flatMap((t) => t.keys));
  assert.ok(extended.has(rule), "45 days is within 60: extended");
  assert.ok(!extended.has(registrationKey(GUARD, PARACHUTE).toXDR("base64")), "a Parachute account's entry at 45 days waits for the 30-day window");
  // Extended to the network maximum, so the next restart finds it far past 30 days.
  const again = new Set<string>();
  await dependencyEntries(l.chain(), deps, { log: () => {}, ozUpkeep: again });
  assert.ok(again.has(OZ_WITH), "admitted again after a second restart");
  // Admission itself still asks for more than 30 days.
  const l2 = new FakeLedger(LATEST);
  ozInstall(l2, OZ_WITH, { liveUntil: LATEST + 25 * D });
  l2.registration(GUARD, OZ_WITH, FAR);
  const young = new Set<string>();
  await dependencyEntries(l2.chain(), { ...deps, registrations: [{ guard: GUARD, account: OZ_WITH }] }, { log: () => {}, ozUpkeep: young });
  assert.equal(young.size, 0);
});

/** The diagnostic event of a contract error `code` raised by `contract` (the guard unless named). */
const guardError = (code: number, contract = GUARD) => [
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new Address(contract).toScAddress().value as never,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvString("escalating error to panic") })),
    }),
  }),
];

test("runOnce: an OZ rescue the guard refuses because the loan or the market moved (302, 304, 305, 316 to 319) is no reason to back off", async () => {
  const names: Record<number, string> = { 302: "HfAboveTrigger", 304: "StalePrice", 305: "NothingToRepay", 316: "FeeAboveBound", 317: "RescueTooSmall", 318: "PostHfNotImproved", 319: "PostHfBelowTrigger" };
  for (const code of [302, 304, 305, 316, 317, 318, 319]) {
    const w = runWorld({ due: OZ_WITH, oz: true, candidates: 0, fail: () => guardError(code) });
    await w.run();
    assert.equal(w.calls.filter((c) => c === "rescue: send").length, 1);
    assert.equal(w.state().ozBackoff?.[OZ_WITH], undefined, `${code}: no backoff`);
    assert.match(w.logs.join("\n"), new RegExp(`GuardError::${names[code]} \\(${code}\\)`));
    await w.run();
    assert.equal(w.calls.filter((c) => c === "rescue: send").length, 2, `${code}: tried again next run`);
  }
});

test("runOnce: an OZ rescue that fails with 316 (the price moved between simulation and inclusion) is retried next run; one the account, a policy or no code fails backs off", async () => {
  const w = runWorld({ due: OZ_WITH, oz: true, candidates: 0, fail: () => guardError(316) });
  await w.run();
  assert.equal(w.state().ozBackoff, undefined);
  assert.match(w.logs.join("\n"), /GuardError::FeeAboveBound \(316\) from guard/);
  await w.run();
  assert.equal(w.calls.filter((c) => c === "rescue: send").length, 2);
  const cases: [string, () => xdr.DiagnosticEvent[]][] = [
    ["the account (SmartAccountError::UnvalidatedContext 3002)", () => guardError(3002, OZ_WITH)],
    ["the Parachute policy (PolicyError::RepayUsed 711)", () => guardError(711, POLICY)],
    ["a contract the keeper does not know", () => guardError(9, STRANGER)],
    ["no contract error", () => []],
  ];
  for (const [what, fail] of cases) {
    const b = runWorld({ due: OZ_WITH, oz: true, candidates: 0, fail });
    await b.run();
    assert.equal(b.state().ozBackoff?.[OZ_WITH]?.ms, OZ_BACKOFF_MS, `${what}: backs off`);
    await b.run();
    assert.equal(b.calls.filter((c) => c === "rescue: send").length, 1, `${what}: not tried again within the hour`);
  }
});

test("runOnce: a rescue the account refuses because its owner paused it in the meantime is named (AccountError::Paused), though the account is in no deployment file", async () => {
  // Tx 2f7d064e on testnet: the owner's set_paused(true) landed one ledger before the rescue, after the keeper's paused read.
  const w = runWorld({ due: PARACHUTE, oz: false, candidates: 0, fail: () => guardError(103, PARACHUTE) });
  await w.run();
  const log = w.logs.join("\n");
  assert.match(log, /AccountError::Paused \(103\) from rescued account/);
  assert.doesNotMatch(log, /unknown contract/);
});

test("runOnce: a rescue of a backed-off OZ account by anyone clears its backoff", async () => {
  let fail = true;
  const w = runWorld({ due: OZ_WITH, oz: true, candidates: 0, fail: () => fail && [] });
  await w.run();
  assert.equal(w.state().ozBackoff?.[OZ_WITH]?.ms, OZ_BACKOFF_MS);
  // Another keeper's rescue of it shows up in the guard's events.
  const other = Keypair.random().publicKey();
  w.events.push({
    contractId: GUARD,
    topic: [xdr.ScVal.scvSymbol("rescue"), new Address(OZ_WITH).toScVal(), new Address(other).toScVal()].map((v) => v.toXDR("base64")),
    value: xdr.ScVal.scvVoid().toXDR("base64"),
    ledger: LATEST,
    txHash: "ab".repeat(32),
    inSuccessfulContractCall: true,
  });
  fail = false;
  await w.run();
  assert.equal(w.state().ozBackoff?.[OZ_WITH], undefined);
  assert.equal(w.calls.filter((c) => c === "rescue: send").length, 2, "and it is rescued again within the hour when due");
});

test("runOnce right after a restart: 1,000 rule-less OZ fakes and one real OZ account, which is read first and rescued on the second run", async () => {
  const w = runWorld({ due: OZ_WITH, oz: true, fresh: true, candidates: 1000 });
  const reads = () => w.calls.filter((c) => c.startsWith("rules"));
  const s1 = await w.run();
  assert.equal(s1.status.lastRunOk, true, w.logs.join("\n"));
  assert.equal(reads()[0], `rules ${OZ_WITH}`, "the account with the policy's Key::Account entry is read first, though it is last in line");
  assert.ok(reads().length <= OZ_POLICY_READS_PER_RUN);
  assert.ok(w.state().ozRules?.[OZ_WITH], "accepted on the first run");
  assert.ok(!w.calls.includes("rescue: send"));
  const n1 = reads().length;
  await w.run();
  assert.ok(w.calls.includes("rescue: send"), "rescued on the second run");
  assert.ok(reads().filter((c) => c === `rules ${OZ_WITH}`).length >= 2, "its rules were read again before the rescue");
  assert.ok(reads().length - n1 <= OZ_POLICY_READS_PER_RUN + 1, "the second run's reads stay under the cap (plus the rescue's own)");
});

test("runOnce right after a restart: 1,000 OZ fakes with one Parachute rule each and one real OZ account last in line, which is rescued within the first runs", async () => {
  // A fake can install the policy on one rule (the pool's) for the price of a transaction; its Key::Account entry then exists, with debt_rule None.
  const w = runWorld({ due: OZ_WITH, oz: true, fresh: true, candidates: 1000, oneRule: true });
  const reads = () => w.calls.filter((c) => c.startsWith("rules"));
  let runs = 0;
  while (!w.calls.includes("rescue: send") && runs < 3) {
    const st = await w.run();
    runs++;
    assert.equal(st.status.lastRunOk, true, w.logs.join("\n"));
  }
  assert.ok(w.calls.includes("rescue: send"), "rescued within the first three runs");
  assert.equal(runs, 2, "accepted on the first run, rescued on the second");
  assert.equal(reads()[0], `rules ${OZ_WITH}`, "the account with both rules set is read first; the one-rule fakes wait");
  assert.ok(reads().length <= 2 * OZ_POLICY_READS_PER_RUN + 1);
});

test("runOnce: a run that changes nothing does not write the state", async () => {
  const w = runWorld({ due: PARACHUTE, oz: false, candidates: 1, writeMinIntervalS: 1e9 });
  await w.run(); // rescues and reads the one candidate: written
  assert.equal(w.puts(), 1);
  await w.run(); // the candidate was read today, nothing is due
  assert.match(w.logs.at(-1)!, /state not written/);
  assert.equal(w.puts(), 1);
});
