// Keeper support for OpenZeppelin smart accounts protected by the Parachute
// policy (oz.ts), against a fake Chain (fake-chain.ts): discovery and the TTL
// filter accept our account wasm, or a known OZ wasm with the policy's rules,
// and nothing else; the rescuer signs an OZ account's entries with the rule
// ids, reads its pause from the policy, and skips an account it cannot rescue.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, type Transaction, xdr } from "@stellar/stellar-sdk";
import { cid, FakeLedger } from "./fake-chain.ts";
import { authFor, ourRegistrations, reviveOzCandidates } from "./keeper-run.ts";
import { freshState, OZ_RECHECK_MS } from "./keeper-state.ts";
import { type AccountAuth, accountType, NotProtected, ozAuthPayload, ozContexts, ozRescueRuleIds, type OzRules, ozWasms, policyOf } from "./oz.ts";
import { Keeper } from "./rescuer.ts";
import { codeKey, dependencyEntries, instanceKey, ozAccountKey, registrationKey, ruleEntryIds } from "./ttl.ts";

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

/** A ContextRuleEntry ledger entry value (OZ v0.8.0 storage.rs) for rule `id`. */
const ruleEntry = (id: number, signers: number[], policies: number[]) =>
  ({
    contractData: {
      val: nativeToScVal(
        { context_type: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CallContract"), new Address(id === RULES.pool ? POOL : PUSD).toScVal()]), name: `rule ${id}`, policy_ids: policies, signer_ids: signers, valid_until: null },
        { type: { context_type: ["symbol"], name: ["symbol", "string"], policy_ids: ["symbol", "u32"], signer_ids: ["symbol", "u32"], valid_until: ["symbol"] } },
      ),
    },
  }) as unknown;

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

test("TTL: an accepted OZ account is watched within the rent rules; one without the policy is left out and logged once", async () => {
  const { l } = world();
  l.contract(GUARD, "11".repeat(32), SOON);
  l.put(codeKey(OURS), {}, SOON);
  l.put(codeKey(OZ), {}, SOON);
  const deps = {
    contracts: [{ label: "guard", id: GUARD }],
    registrations: [PARACHUTE, OZ_WITH, OZ_WITHOUT, STRANGER].map((account) => ({ guard: GUARD, account })),
    accountWasm: OURS,
    ozWasm: [OZ],
    ozAccounts: [{ account: OZ_WITH, policy: POLICY, rules: RULES }],
  };
  // OZ_WITH's two rules (no signers, policy 0 = the Parachute policy) and the policy entry they share.
  for (const id of [RULES.pool, RULES.debt]) l.put(ozAccountKey(OZ_WITH, "ContextRuleData", id), ruleEntry(id, [], [0]), SOON);
  l.put(ozAccountKey(OZ_WITH, "PolicyData", 0), {}, SOON);
  l.put(registrationKey(POLICY, OZ_WITH), {}, SOON);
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
  assert.equal(entries.filter((e) => /OZ account .* signer/.test(e.label)).length, 0, "no signers on the Parachute rules");
  assert.equal(entries.filter((e) => e.label.includes(OZ_WITHOUT.slice(0, 8)) || e.key.toXDR("base64") === registrationKey(POLICY, OZ_WITHOUT).toXDR("base64")).length, 0);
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

test("TTL: an archived or removed rule entry is still listed (it shows as missing), with whatever it names", async () => {
  const { l } = world();
  l.put(ozAccountKey(OZ_WITH, "ContextRuleData", 1), ruleEntry(1, [3], [0, 4]), LATEST - 10);
  const entries = await dependencyEntries(l.chain(), { contracts: [], registrations: [{ guard: GUARD, account: OZ_WITH }], accountWasm: OURS, ozWasm: [OZ], ozAccounts: [{ account: OZ_WITH, policy: POLICY, rules: RULES }] }, { log: () => {} });
  const labels = entries.filter((e) => e.label.startsWith("OZ account")).map((e) => e.label.replace(/^OZ account \w+ /, ""));
  assert.deepEqual(labels, ["rule 1", "signer 3", "policy 0", "policy 4", "rule 2"]);
  assert.deepEqual(ruleEntryIds({}), undefined, "not a contract data entry");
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
