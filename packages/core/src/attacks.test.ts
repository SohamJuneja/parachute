import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ATTACKS, type Expect, matches, type Outcome, primaryError, refText, refUrl, replayExpect } from "./attacks.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const lineOf = (path: string, n: number): string => readFileSync(join(ROOT, path), "utf8").split(/\r?\n/)[n - 1] ?? "";

const refused = (over: Partial<Outcome>): Outcome => ({ refused: true, errors: [], messages: [], raw: "HostError", latestLedger: 1, ...over });
const named = (code: number, name: string) => ({ contract: "C", role: "r", code, name });

test("every attack cites the line of the assertion that proves its refusal", () => {
  // What the cited line must contain: the error name or code the test asserts.
  const needle: Record<string, string> = {
    "1": "GuardError::HfAboveTrigger",
    "2": "GuardError::FeeAboveBound",
    "3": "GuardError::AboveNeeded",
    "4a": "assert_code(&ev, 206",
    "4b": "assert_code(&ev, 201",
    "5a": "assert_code(&ev, 201",
    "5b": "assert_code(&ev, 201",
    "6a": "assert_code(&ev, 201",
    "6b": "202",
    "7": "assert_code(&ev, 103",
    "8a": "assert!(!act(&w)",
    "8b": "assert_code(&ev, 205",
  };
  const nextNeedle: Record<string, string> = { "4b": "assert_code(&ev, 215", "5a": "assert_code(&ev, 207", "5b": "assert_code(&ev, 207", "6b": "assert_code(&ev, 203" };
  assert.deepEqual(ATTACKS.map((a) => a.id), ["1", "2", "3", "4a", "4b", "5a", "5b", "6a", "6b", "7", "8a", "8b"]);
  assert.deepEqual(Object.keys(needle).sort(), ATTACKS.map((a) => a.id).sort());
  for (const a of ATTACKS) {
    assert.ok(lineOf(a.ref.path, a.ref.line).includes(needle[a.id]!), `${a.id}: ${refText(a.ref)} is "${lineOf(a.ref.path, a.ref.line).trim()}"`);
    if (a.ref.from) assert.ok(a.ref.from < a.ref.line, a.id);
    if (a.next) assert.ok(lineOf(a.next.ref.path, a.next.ref.line).includes(nextNeedle[a.id]!), `${a.id} next: ${refText(a.next.ref)}`);
    else assert.equal(nextNeedle[a.id], undefined, `${a.id} has no next wall`);
  }
  assert.ok(lineOf("contracts/guard/tests/security.rs", 272).includes("GuardError::FeeAboveBound"));
  assert.ok(lineOf("contracts/guard/tests/rescue_auth.rs", 308).includes("assert_code(&ev, 206"));
  // the eight items of the brief are all there
  assert.deepEqual([...new Set(ATTACKS.map((a) => a.group))], [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("refs format as file:line and link to the line range", () => {
  assert.equal(refText({ path: "a.rs", line: 9 }), "a.rs:9");
  assert.equal(refText({ path: "a.rs", from: 3, line: 9 }), "a.rs:3-9");
  assert.ok(refUrl({ path: "a.rs", from: 3, line: 9 }).endsWith("/a.rs#L3-L9"));
  assert.ok(refUrl({ path: "a.rs", line: 9 }).endsWith("/a.rs#L9"));
});

test("a contract refusal matches only its own code and name", () => {
  const e: Expect = { kind: "contract", code: 201, name: "RescueError::NotArmed" };
  assert.ok(matches(refused({ errors: [named(201, "RescueError::NotArmed")] }), e));
  assert.ok(!matches(refused({ errors: [named(202, "RescueError::ArmStale")] }), e));
  assert.ok(!matches(refused({ errors: [named(201, "PoolError::#201")] }), e));
  assert.ok(!matches({ ...refused({ errors: [named(201, "RescueError::NotArmed")] }), refused: false }, e));
  assert.equal(primaryError(refused({ errors: [named(103, "AccountError::Paused"), named(201, "RescueError::NotArmed")] }), e), "RescueError::NotArmed (201)");
  assert.equal(primaryError({ ...refused({}), refused: false }, e), "not refused");
});

test("a host refusal matches only with no code from our contracts", () => {
  const e: Expect = { kind: "host", text: "Error(Auth, InvalidAction)" };
  assert.ok(matches(refused({ host: "Error(Auth, InvalidAction)" }), e));
  assert.ok(!matches(refused({ host: "Error(Auth, InvalidAction)", errors: [named(205, "RescueError::WrongRoot")] }), e));
  assert.ok(matches(refused({ host: "Error(Auth, InvalidAction)", errors: [named(10, "SacError::BalanceError")] }), e));
  assert.ok(!matches(refused({ host: "Error(Contract, #302)" }), e));
});

test("a replay meets the pause, a stale arm or no arm", () => {
  assert.deepEqual(replayExpect(true, { ledger: 5 }), replayExpect(true, null));
  assert.deepEqual(replayExpect(true, null), { kind: "contract", code: 103, name: "AccountError::Paused" });
  assert.deepEqual(replayExpect(false, { ledger: 5 }), { kind: "contract", code: 202, name: "RescueError::ArmStale" });
  assert.deepEqual(replayExpect(false, null), { kind: "contract", code: 201, name: "RescueError::NotArmed" });
});
