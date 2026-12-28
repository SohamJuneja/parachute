import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { ATTACKS, diagnose, eventsLine, type Expect, headlineFor, matches, type Outcome, primaryError, refText, refUrl, REPLAY_REFUSALS, replayExpect, type TestRef, UNVERIFIED } from "./attacks.ts";
import { mergeDeployment, type StaticDeployment } from "./deployment.ts";
import { ErrorNamer } from "./errors.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const fileLines = (path: string): string[] => readFileSync(join(ROOT, path), "utf8").split(/\r?\n/);
const lineOf = (path: string, n: number): string => fileLines(path)[n - 1] ?? "";
const rangeOf = (r: TestRef): string => fileLines(r.path).slice((r.from ?? r.line) - 1, r.line).join("\n");

const refused = (over: Partial<Outcome>): Outcome => ({ refused: true, errors: [], messages: [], raw: "HostError", latestLedger: 1, ...over });
const named = (code: number, name: string, contract = "C") => ({ contract, role: "r", code, name });

// What each cited range must hold: the same call the page makes (contract,
// function and the arguments that make it this attack) and the code it
// asserts. B5 of the review: a line that merely holds the code is not enough.
const SAME_CALL: Record<string, string[]> = {
  "1": ["guard.try_rescue(&account, &keeper, &(100 * S7), &0)", "GuardError::HfAboveTrigger"],
  "2": ["q.amount, q.max_fee + 1, GuardError::FeeAboveBound", "guard.try_rescue(&account, &keeper, &amount, &fee)", "assert_eq!(got.err(), Some(Ok(want)))"],
  "3": ["bound + 1, 0, GuardError::AboveNeeded", "guard.try_rescue(&account, &keeper, &amount, &fee)", "assert_eq!(got.err(), Some(Ok(want)))"],
  "4a": ["submit_invocation(&w, &r.account, &r.account, &attacker,", "delegated_entry(&w, &r.account, &[&r.delegate], root)", "w.pool().try_submit(&r.account, &r.account, &attacker, &reqs)", "assert_code(&ev, 206,"],
  "4b": ["fee_invocation(&w, &r.account, &attacker, S7)", "delegated_entry(&w, &r.account, &[&r.delegate], fee_root)", "try_transfer(&r.account, &attacker, &S7)", "assert_code(&ev, 201,"],
  "5a": ["req(env, REPAY, &w.usdc, S7)", "request_type: BORROW", "delegated_entry(&w, &r.account, &[&r.delegate], root)", "w.pool().try_submit(&r.account, &r.account, &r.account, &reqs)", "assert_code(&ev, 201,"],
  "5b": ["req(env, REPAY, &w.usdc, S7)", "request_type: WITHDRAW_COLLATERAL", "delegated_entry(&w, &r.account, &[&r.delegate], root)", "w.pool().try_submit(&r.account, &r.account, &r.account, &reqs)", "assert_code(&ev, 201,"],
  "6a": ["req(env, REPAY, &w.usdc, q.amount)", "submit_invocation(&w, &account, &account, &account, &reqs,", "delegated_entry(&w, &account, &[&delegate_id], root)", "w.pool().try_submit(&account, &account, &account, &reqs)", "assert_code(&ev, 201,"],
  "6b": ["l.sequence_number += 1;", "submit_invocation(w, acct, acct, acct, &reqs,", "delegated_entry(w, acct, &[&r.delegate], root)", "w.pool().try_submit(acct, acct, acct, &reqs)", "has_code(&diag_lines(env), 202)"],
  "7": ["set_paused(&w, &r, true)", "rescue_entries(&w, &r, &keeper,", "guard.try_rescue(&r.account, &keeper,", "assert_code(&ev, 103,"],
  "8a": ["account_entry(&w, &w.account, pause_root(&w, true))", "w.env.set_auths(&[a])", "try_set_paused(&true)", "Error(Auth, InvalidAction)", "Unauthorized function call for address"],
  "8b": ['"set_paused", std::vec![sc(env, true)]', "delegated_entry(&w, &r.account, &[&r.delegate], root)", "try_set_paused(&true)", "assert_code(&ev, 205,"],
};
/** By attack and code: the same call in each test cited instead for that code. */
const SAME_CALL_ALT: Record<string, Record<number, string[]>> = {
  "6b": {
    203: ["req(env, REPAY, &w.usdc, S7)", "w.pool().try_submit(&account, &account, &account, &small)", "assert_code(&ev, 203,"],
    201: ["l.sequence_number += 101;", "get_arm(&r.account).is_none()", "submit_invocation(&w, &r.account, &r.account, &r.account, &reqs,", "w.pool().try_submit(&r.account, &r.account, &r.account, &reqs)", "assert_code(&ev, 201,"],
  },
};
const SAME_CALL_NEXT: Record<string, string[]> = {
  "4b": ["fee_invocation(&w, &account, &other, armed_fee)", "usdc.try_transfer(&account, &other, &armed_fee)", "assert_code(&ev, 215,"],
  "5a": ["req(env, BORROW, &w.usdc, 10 * S7)", "w.pool().try_submit(&account, &account, &account, &borrow)", "assert_code(&ev, 207,"],
  "5b": ["req(env, WITHDRAW_COLLATERAL, &w.xlm, 10 * S7)", "w.pool().try_submit(&account, &account, &account, &wd)", "assert_code(&ev, 207,"],
  "6b": ["req(env, REPAY, &w.usdc, S7)", "w.pool().try_submit(&account, &account, &account, &small)", "assert_code(&ev, 203,"],
};

test("every cited test makes the same call as the attack and asserts the same refusal", () => {
  assert.deepEqual(ATTACKS.map((a) => a.id), ["1", "2", "3", "4a", "4b", "5a", "5b", "6a", "6b", "7", "8a", "8b"]);
  const check = (what: string, r: TestRef, needles: string[] | undefined) => {
    assert.ok(needles, `${what}: no needles`);
    const text = rangeOf(r);
    for (const n of needles) assert.ok(text.includes(n), `${what}: ${refText(r)} lacks "${n}":\n${text}`);
    if (r.from) assert.ok(r.from < r.line, what);
  };
  for (const a of ATTACKS) {
    check(a.id, a.ref, SAME_CALL[a.id]);
    if (a.alts) {
      assert.deepEqual(a.alts.map((x) => x.code).sort(), Object.keys(SAME_CALL_ALT[a.id] ?? {}).map(Number).sort(), `${a.id} alt codes`);
      for (const x of a.alts) check(`${a.id} alt ${x.code}`, x.ref, SAME_CALL_ALT[a.id]![x.code]);
    } else assert.equal(SAME_CALL_ALT[a.id], undefined, `${a.id} has no alt`);
    if (a.next) check(`${a.id} next`, a.next.ref, SAME_CALL_NEXT[a.id]);
    else assert.equal(SAME_CALL_NEXT[a.id], undefined, `${a.id} has no next wall`);
  }
  // the "also" refs
  check("2 also", { path: "contracts/guard/tests/security.rs", from: 268, line: 272 }, ["guard.try_rescue(&r.account, &keeper, &amount, &fee_on_amount)", "GuardError::FeeAboveBound"]);
  check("4a also", { path: "contracts/guard/tests/rescue_auth.rs", from: 294, line: 300 }, ["&keeper_spender", "assert_code(&ev, 206,"]);
  assert.deepEqual([...new Set(ATTACKS.map((a) => a.group))], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(lineOf("contracts/guard/tests/rescue_auth.rs", 911).includes("assert_code(&ev, 201"));
});

test("refs format as file:line and link to the line range", () => {
  assert.equal(refText({ path: "a.rs", line: 9 }), "a.rs:9");
  assert.equal(refText({ path: "a.rs", from: 3, line: 9 }), "a.rs:3-9");
  assert.ok(refUrl({ path: "a.rs", from: 3, line: 9 }).endsWith("/a.rs#L3-L9"));
  assert.ok(refUrl({ path: "a.rs", line: 9 }).endsWith("/a.rs#L9"));
});

// Diagnostic events of attacks 4a and 8a as testnet returned them on
// 2026-12-27 (the `error` events only, base64 XDR).
const H = "CBSLMZKLT2KO6HGDTTGMLVWTDIODAV5VQ5EYFSCT34DGD4CRVLNRS7QO";
const OWNER = "GBEVFWS7P37PRPJTWYIBLQTVLXVCN6PKKA32TP4WCBUBHEN3O7GHFPA2";
const EV_4A = [
  "AAAAAAAAAAAAAAABu9/16njCce/V3VHSAdghxIN79iMdWO7bX6Dc5zFvZHgAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAADOAAAADgAAADZlc2NhbGF0aW5nIE9rKFNjRXJyb3JUeXBlOjpDb250cmFjdCkgZnJhbWUtZXhpdCB0byBFcnIAAA==",
  "AAAAAAAAAAAAAAABZLZlS56U7xzDnMzF1tMaHDBXtYdJgshT3wZh8FGq2xkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAADOAAAADgAAAFFlc2NhbGF0aW5nIGVycm9yIHRvIFZNIHRyYXAgZnJvbSBmYWlsZWQgaG9zdCBmdW5jdGlvbiBjYWxsOiBkZWxlZ2F0ZV9hY2NvdW50X2F1dGgAAAA=",
  "AAAAAAAAAAAAAAABXux5Yj/pmQQj+Yoh41POgo0aHgG9R3sO3pNWog2xsMUAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAAEAAAAAEAAAADAAAADgAAAChmYWlsZWQgYWNjb3VudCBhdXRoZW50aWNhdGlvbiB3aXRoIGVycm9yAAAAEgAAAAFktmVLnpTvHMOczMXW0xocMFe1h0mCyFPfBmHwUarbGQAAAAIAAAAAAAAAzg==",
  "AAAAAAAAAAAAAAABXux5Yj/pmQQj+Yoh41POgo0aHgG9R3sO3pNWog2xsMUAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAADgAAAEhlc2NhbGF0aW5nIGVycm9yIHRvIFZNIHRyYXAgZnJvbSBmYWlsZWQgaG9zdCBmdW5jdGlvbiBjYWxsOiByZXF1aXJlX2F1dGg=",
];
const EV_8A = [
  "AAAAAAAAAAAAAAABZLZlS56U7xzDnMzF1tMaHDBXtYdJgshT3wZh8FGq2xkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAAEAAAAAEAAAACAAAADgAAACZVbmF1dGhvcml6ZWQgZnVuY3Rpb24gY2FsbCBmb3IgYWRkcmVzcwAAAAAAEgAAAAAAAAAASVLaX37++L0zthAVwnVd6ib56lA3qb+WEGgTkbt3zHI=",
  "AAAAAAAAAAAAAAABZLZlS56U7xzDnMzF1tMaHDBXtYdJgshT3wZh8FGq2xkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAADgAAAFFlc2NhbGF0aW5nIGVycm9yIHRvIFZNIHRyYXAgZnJvbSBmYWlsZWQgaG9zdCBmdW5jdGlvbiBjYWxsOiByZXF1aXJlX2F1dGhfZm9yX2FyZ3MAAAA=",
  "AAAAAAAAAAAAAAABZLZlS56U7xzDnMzF1tMaHDBXtYdJgshT3wZh8FGq2xkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAAEAAAAAEAAAADAAAADgAAAChmYWlsZWQgYWNjb3VudCBhdXRoZW50aWNhdGlvbiB3aXRoIGVycm9yAAAAEgAAAAFktmVLnpTvHMOczMXW0xocMFe1h0mCyFPfBmHwUarbGQAAAAIAAAAJAAAABg==",
  "AAAAAAAAAAAAAAABZLZlS56U7xzDnMzF1tMaHDBXtYdJgshT3wZh8FGq2xkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAADgAAAEhlc2NhbGF0aW5nIGVycm9yIHRvIFZNIHRyYXAgZnJvbSBmYWlsZWQgaG9zdCBmdW5jdGlvbiBjYWxsOiByZXF1aXJlX2F1dGg=",
];
const decode = (list: string[]) => list.map((b) => xdr.DiagnosticEvent.fromXDR(b, "base64"));
const st = mergeDeployment(JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8")) as StaticDeployment);
const namer = () => {
  const n = new ErrorNamer(st);
  n.addAccount(H, "healthy target account");
  return n;
};
const WRONG_PARTIES: Expect = { kind: "contract", code: 206, name: "RescueError::WrongParties" };
const NO_OWNER: Expect = { kind: "host", text: "Error(Auth, InvalidAction)" };
const AUTH = "Error(Auth, InvalidAction)";

test("4a: the events name WrongParties from the rescue delegate inside __check_auth", () => {
  const d = diagnose(decode(EV_4A), namer());
  assert.deepEqual(d.errors.map((e) => [e.contract, e.code, e.name]), [[st.contracts.rescue_delegate, 206, "RescueError::WrongParties"]]);
  assert.deepEqual(d.authFailure, { account: H, code: 206, error: "Error(Contract, #206)" });
  assert.equal(d.unauthorized, undefined);
  const o = refused({ ...d, host: AUTH });
  assert.ok(matches(o, WRONG_PARTIES, st.contracts.rescue_delegate));
  assert.ok(!matches(o, WRONG_PARTIES, st.contracts.guard), "the right code from the wrong contract does not count");
  assert.deepEqual(headlineFor(o, WRONG_PARTIES, true), { headline: { tag: "Refused", error: "RescueError::WrongParties (206)" } });
  assert.match(eventsLine(o, WRONG_PARTIES), /^Diagnostic events: RescueError::WrongParties \(206\) raised by the rescue delegate CC55\.\.\.R2JV inside __check_auth; the host then failed authentication for CBSL\.\.\.S7QO with Error\(Contract, #206\)\.$/);
});

test("when no event carries the delegate's error, the headline is an auth failure and it does not count", () => {
  // The same events without the delegate's own error event: only the
  // account's pass-through copy and the host's lines are left.
  const d = diagnose(decode(EV_4A.slice(1)), namer());
  assert.ok(!d.errors.some((e) => e.contract === st.contracts.rescue_delegate));
  const o = refused({ ...d, host: AUTH });
  const ok = matches(o, WRONG_PARTIES, st.contracts.rescue_delegate);
  assert.equal(ok, false);
  const h = headlineFor(o, WRONG_PARTIES, ok);
  assert.deepEqual(h.headline, { tag: "Refused, reason not shown", error: "auth failure" });
  assert.equal(h.headline.tag, UNVERIFIED);
  assert.notEqual(h.headline.tag, headlineFor(refused({}), WRONG_PARTIES, true).headline.tag, "an unverified refusal has its own tag");
  assert.match(h.unshown!, /RescueError::WrongParties \(206\), is what the test proves/);
  // and with no events at all
  const bare = refused({ host: AUTH });
  assert.equal(headlineFor(bare, WRONG_PARTIES, matches(bare, WRONG_PARTIES)).headline.error, "auth failure");
  assert.equal(eventsLine(bare, WRONG_PARTIES), "Diagnostic events: no event names a contract error.");
});

test("8a: the events name the owner as unauthorized and carry no contract error", () => {
  const d = diagnose(decode(EV_8A), namer());
  assert.deepEqual(d.errors, []);
  assert.equal(d.unauthorized, OWNER);
  assert.equal(d.authFailure?.account, H);
  assert.equal(d.authFailure?.code, undefined);
  const o = refused({ ...d, host: AUTH });
  assert.ok(matches(o, NO_OWNER, OWNER));
  assert.ok(!matches(o, NO_OWNER, H), "it must be the owner the host names");
  assert.ok(!matches({ ...o, errors: [named(205, "RescueError::WrongRoot")] }, NO_OWNER, OWNER));
  assert.match(eventsLine(o, NO_OWNER, OWNER), /"Unauthorized function call for address" for GBEV\.\.\.FPA2 \(the account's owner\)\.$/);
});

test("a contract refusal matches only its own code and name", () => {
  const e: Expect = { kind: "contract", code: 201, name: "RescueError::NotArmed" };
  assert.ok(matches(refused({ errors: [named(201, "RescueError::NotArmed")] }), e));
  assert.ok(!matches(refused({ errors: [named(202, "RescueError::ArmStale")] }), e));
  assert.ok(!matches(refused({ errors: [named(201, "PoolError::#201")] }), e));
  assert.ok(!matches({ ...refused({ errors: [named(201, "RescueError::NotArmed")] }), refused: false }, e));
  assert.equal(primaryError(refused({ errors: [named(103, "AccountError::Paused"), named(201, "RescueError::NotArmed")] }), e), "RescueError::NotArmed (201)");
  assert.equal(headlineFor({ ...refused({}), refused: false, raw: "accepted" }, e, false).headline.tag, "NOT refused");
  // The events name another code: "Refused" with that error, and a note that it is not counted.
  const other = headlineFor(refused({ host: "Error(Contract, #302)", errors: [named(302, "GuardError::HfAboveTrigger")] }), e, false);
  assert.deepEqual(other.headline, { tag: "Refused", error: "GuardError::HfAboveTrigger (302)" });
  assert.match(other.unshown!, /not the expected RescueError::NotArmed \(201\), so this result is not counted\.$/);
  // A host error with no contract code behind it: refused, but not as expected.
  assert.equal(headlineFor(refused({ host: "Error(Storage, ExceededLimit)" }), e, false).headline.tag, "Refused, but not as expected");
});

test("a replay meets the pause, a stale arm, its own ledger's used arm, or no arm", () => {
  assert.deepEqual(replayExpect(false, { ledger: 5 }, 5), { kind: "contract", code: 203, name: "RescueError::ArmConsumed" });
  assert.deepEqual(replayExpect(false, { ledger: 5 }, 6), { kind: "contract", code: 202, name: "RescueError::ArmStale" });
  assert.deepEqual(replayExpect(true, { ledger: 5 }, 5), { kind: "contract", code: 103, name: "AccountError::Paused" });
  assert.deepEqual(REPLAY_REFUSALS.map((x) => (x.kind === "contract" ? x.code : 0)), [201, 202, 203]);
  assert.deepEqual(replayExpect(true, { ledger: 5 }), replayExpect(true, null));
  assert.deepEqual(replayExpect(true, null), { kind: "contract", code: 103, name: "AccountError::Paused" });
  assert.deepEqual(replayExpect(false, { ledger: 5 }), { kind: "contract", code: 202, name: "RescueError::ArmStale" });
  assert.deepEqual(replayExpect(false, null), { kind: "contract", code: 201, name: "RescueError::NotArmed" });
});
