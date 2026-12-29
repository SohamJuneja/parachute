// "Try to break it" (web/break/, npm run break). Each attack builds the
// transaction an attacker would send to the deployed testnet contracts, with
// the attacker's own key as the source, and simulates it. Nothing is signed
// or submitted. The expected refusal of each one is the one the contract
// tests prove (contracts/guard/tests/rescue_auth.rs, security.rs and
// contracts/account/src/test.rs); every result names that test by file:line.
//
// The targets are two live accounts made by scripts/setup-break.ts
// (deployments/break-targets.json):
// - healthy: HF about 4.3, trigger 1.05, not paused;
// - paused: HF about 1.43, under its 1.5 trigger without anyone moving the
//   shared oracle, paused by its owner so no keeper rescues it.
//
// One limit of a live chain, stated on the page: the rescue delegate honours
// an arm only in the ledger of the guard's own rescue (contracts/rescue_delegate
// `arm`; `arm.ledger != env.ledger().sequence()` is ArmStale), and nobody but
// the guard can arm it. A simulation runs at the RPC's latest ledger
// (stellar-rpc internal/methods/simulate_transaction.go: params.LedgerSeq =
// latestLedger, no + 1), so it is the rescue's own ledger only while that is
// the newest one the RPC has. The delegate checks a call's shape before it
// reads the arm: a root that is neither pool.submit nor the fee transfer is
// WrongRoot (205, attack 8b) and a submit whose parties are not all the
// account is WrongParties (206, attack 4a). Every other call through the
// delegate meets the arm check: NotArmed (201) with no arm stored, ArmStale
// (202) for an arm from an earlier ledger, and for a replay (6b) simulated in
// the rescue's own ledger ArmConsumed (203), because that rescue used the arm.
// The checks behind that wall (fee recipient, request types) run only inside
// a rescue; the page shows them as the next wall, with the test that proves each.
//
// What counts as shown: the chain returns Error(Auth, InvalidAction) for every
// refusal inside __check_auth, and the specific reason is only in the
// simulation's diagnostic events (the contract that raised it and its code,
// then the host's "failed account authentication with error" for the
// account). A result counts as refused with the expected error only when
// those events carry it, from the expected contract.
//
// SDK references (@stellar/stellar-sdk 17.4.0, lib/esm/): buildWithDelegatesEntry
// base/auth.d.ts:290-314; simulateTransaction authMode rpc/server.d.ts:681-732.

import { Address, BASE_FEE, buildWithDelegatesEntry, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { type Chain, fmt7, REQ, request, S7, sv, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { ErrorNamer, hostMessages, type NamedError } from "./errors.ts";
import type { Quote } from "./rescuer.ts";
import { allRescues } from "./protect.ts";
import { instanceWasm } from "./ttl.ts";
import { ozAuthPayload, ozDelegated, ozPaused, ozRescueAuth, ozRules } from "./oz.ts";
import { Buffer } from "buffer";

/** deployments/break-targets.json */
export type BreakTargets = {
  owner: string;
  guard: string;
  pool: string;
  rescueDelegate: string;
  healthy: { account: string; trigger: string };
  paused: { account: string; trigger: string };
  /** A rescue that landed, replayed when the RPC has no newer one (attack 6b). */
  replay?: { account: string; hash: string; ledger: number; sent: string };
  /** The OpenZeppelin targets of attacks 9 to 13 (npm run setup:break -- --oz). */
  oz?: OzTargets;
};

/** deployments/break-targets.json `oz`: OpenZeppelin smart accounts with the two Parachute rules on the demo guard's policy. */
export type OzTargets = {
  owner: string;
  guard: string;
  pool: string;
  policy: string;
  healthy: { account: string; trigger: string; rules: { pool: number; debt: number } };
  paused: { account: string; trigger: string; rules: { pool: number; debt: number } };
  /** An OZ rescue that landed, replayed when the RPC has no newer one (attack 12c). */
  replay?: { account: string; hash: string; ledger: number; sent: string };
};

/** Where the contract tests prove a refusal. `line` is the assertion. */
export type TestRef = { path: string; line: number; from?: number };
export const REPO_BLOB = "https://github.com/SohamJuneja/parachute/blob/main/";
export const refText = (r: TestRef): string => `${r.path}:${r.from ? `${r.from}-` : ""}${r.line}`;
export const refUrl = (r: TestRef): string => `${REPO_BLOB}${r.path}#L${r.from ?? r.line}${r.from ? `-L${r.line}` : ""}`;

const RA = "contracts/guard/tests/rescue_auth.rs";
const SEC = "contracts/guard/tests/security.rs";
const PROPS = "contracts/guard/tests/properties.rs";
const ACCT_TEST = "contracts/account/src/test.rs";
const OZ_TEST = "contracts/guard/tests/oz_account.rs";

/** A refusal: a contract error by code and full name, or a host error with no contract code. */
export type Expect = { kind: "contract"; code: number; name: string } | { kind: "host"; text: string };

const E = {
  HfAboveTrigger: { kind: "contract", code: 302, name: "GuardError::HfAboveTrigger" },
  FeeAboveBound: { kind: "contract", code: 316, name: "GuardError::FeeAboveBound" },
  AboveNeeded: { kind: "contract", code: 312, name: "GuardError::AboveNeeded" },
  Paused: { kind: "contract", code: 103, name: "AccountError::Paused" },
  NotArmed: { kind: "contract", code: 201, name: "RescueError::NotArmed" },
  ArmStale: { kind: "contract", code: 202, name: "RescueError::ArmStale" },
  ArmConsumed: { kind: "contract", code: 203, name: "RescueError::ArmConsumed" },
  WrongRoot: { kind: "contract", code: 205, name: "RescueError::WrongRoot" },
  WrongParties: { kind: "contract", code: 206, name: "RescueError::WrongParties" },
  WrongRequestType: { kind: "contract", code: 207, name: "RescueError::WrongRequestType" },
  WrongFeeRecipient: { kind: "contract", code: 215, name: "RescueError::WrongFeeRecipient" },
  NoOwner: { kind: "host", text: "Error(Auth, InvalidAction)" },
  // an OpenZeppelin smart account (v0.8.0 packages/accounts/src/smart_account/mod.rs:588-626)
  ContextRuleNotFound: { kind: "contract", code: 3000, name: "SmartAccountError::ContextRuleNotFound" },
  UnvalidatedContext: { kind: "contract", code: 3002, name: "SmartAccountError::UnvalidatedContext" },
  UnauthorizedSigner: { kind: "contract", code: 3016, name: "SmartAccountError::UnauthorizedSigner" },
  // the Parachute policy (contracts/oz/policy/src/lib.rs)
  PolicyNotArmed: { kind: "contract", code: 702, name: "PolicyError::NotArmed" },
  PolicyArmStale: { kind: "contract", code: 703, name: "PolicyError::ArmStale" },
  PolicyWrongRequestType: { kind: "contract", code: 706, name: "PolicyError::WrongRequestType" },
  PolicyRepayUsed: { kind: "contract", code: 711, name: "PolicyError::RepayUsed" },
  PolicyWrongFeeRecipient: { kind: "contract", code: 715, name: "PolicyError::WrongFeeRecipient" },
  PolicyPaused: { kind: "contract", code: 722, name: "PolicyError::Paused" },
} as const satisfies Record<string, Expect>;

export const expectText = (e: Expect): string => (e.kind === "contract" ? `${e.name} (${e.code})` : `host ${e.text}, no contract error code`);

/** The check an attack meets next inside a rescue, the one moment an arm exists. */
export type NextWall = { expect: Expect; ref: TestRef; text: string };

export type AttackInfo = {
  id: string;
  /** the item in the list: 1 to 8 on Parachute accounts, 9 to 13 on OpenZeppelin smart accounts */
  group: number;
  title: string;
  /** what the attacker tries, in one sentence */
  attempt: string;
  target: "healthy" | "paused" | "replay" | "ozHealthy" | "ozPaused" | "ozReplay";
  ref: TestRef;
  /** the tests to cite instead when the chain returns one of these codes (attack 6b: 201 for an expired arm, 203 for its own ledger) */
  alts?: { code: number; ref: TestRef }[];
  also?: TestRef[];
  next?: NextWall;
};

export const ATTACKS: AttackInfo[] = [
  {
    id: "1",
    group: 1,
    title: "Rescue while HF is above the trigger",
    attempt: "Call guard.rescue on the healthy account, repaying 100 PUSD from its reserve, while its HF is far above its trigger.",
    target: "healthy",
    ref: { path: RA, line: 123 },
  },
  {
    id: "2",
    group: 2,
    title: "Charge a fee above the curve",
    attempt: "Call guard.rescue on the paused account for its quoted amount with a fee one stroop above 2% of it, the top of the fee curve.",
    target: "paused",
    ref: { path: RA, from: 143, line: 149 },
    also: [{ path: SEC, from: 268, line: 272 }],
  },
  {
    id: "3",
    group: 3,
    title: "Repay more than needed (over 1%)",
    attempt: "Call guard.rescue on the paused account with 1 PUSD more than 1.01 times the repay that reaches its target.",
    target: "paused",
    ref: { path: RA, from: 140, line: 149 },
  },
  {
    id: "4a",
    group: 4,
    title: "Send the repay somewhere else",
    attempt: "Call pool.submit for the healthy account with the attacker as `to`, authorized for the account through its rescue delegate.",
    target: "healthy",
    ref: { path: RA, from: 849, line: 855 },
    also: [{ path: RA, from: 294, line: 300 }],
  },
  {
    id: "4b",
    group: 4,
    title: "Send the fee to the wrong keeper",
    attempt: "Call the PUSD token's transfer from the healthy account to the attacker, authorized through the account's rescue delegate.",
    target: "healthy",
    ref: { path: RA, from: 857, line: 862 },
    next: {
      expect: E.WrongFeeRecipient,
      ref: { path: RA, from: 257, line: 262 },
      text: "Inside a rescue the fee may go only to the keeper the guard armed; any other recipient is refused.",
    },
  },
  {
    id: "5a",
    group: 5,
    title: "Smuggle a Borrow into the submit",
    attempt: "Call pool.submit for the healthy account with a 1 PUSD Repay and a 100 PUSD Borrow, authorized through its rescue delegate.",
    target: "healthy",
    ref: { path: RA, from: 864, line: 871 },
    next: {
      expect: E.WrongRequestType,
      ref: { path: RA, from: 270, line: 276 },
      text: "Inside a rescue the delegate accepts only Repay requests (and a Delete of the account's own auction); a Borrow is refused.",
    },
  },
  {
    id: "5b",
    group: 5,
    title: "Smuggle a WithdrawCollateral into the submit",
    attempt: "Call pool.submit for the healthy account with a 1 PUSD Repay and a 100 XLM WithdrawCollateral, authorized through its rescue delegate.",
    target: "healthy",
    ref: { path: RA, from: 873, line: 880 },
    next: {
      expect: E.WrongRequestType,
      ref: { path: RA, from: 278, line: 284 },
      text: "Inside a rescue the delegate accepts only Repay requests (and a Delete of the account's own auction); a WithdrawCollateral is refused.",
    },
  },
  {
    id: "6a",
    group: 6,
    title: "Use the delegate without arming it",
    attempt: "Call pool.submit(account, account, account, [Repay 10 PUSD]) for the healthy account straight through its rescue delegate, with no rescue in progress.",
    target: "healthy",
    ref: { path: RA, from: 153, line: 159 },
  },
  {
    id: "6b",
    group: 6,
    title: "Replay a used arm",
    attempt: "Take the newest rescue that landed on testnet and send its repay again through the same account's rescue delegate.",
    target: "replay",
    ref: { path: PROPS, from: 365, line: 373 },
    alts: [
      { code: 201, ref: { path: RA, from: 901, line: 911 } },
      { code: 203, ref: { path: RA, from: 226, line: 232 } },
    ],
    next: {
      expect: E.ArmConsumed,
      ref: { path: RA, from: 226, line: 232 },
      text: "Even in the rescue's own ledger, a second repay through the same arm is refused: each arm approves one repay.",
    },
  },
  {
    id: "7",
    group: 7,
    title: "Rescue a paused account",
    attempt: "Call guard.rescue on the paused account for its quoted amount (fee 0), authorized through its rescue delegate exactly as a keeper would.",
    target: "paused",
    ref: { path: RA, from: 702, line: 718 },
  },
  {
    id: "8a",
    group: 8,
    title: "Call the account without the owner",
    attempt: "Call set_paused(true) on the healthy account with the account's own authorization entry and no entry from its owner.",
    target: "healthy",
    ref: { path: ACCT_TEST, from: 359, line: 370 },
  },
  {
    id: "8b",
    group: 8,
    title: "Call the account through the delegate",
    attempt: "Call set_paused(true) on the healthy account, authorized through its rescue delegate instead of its owner.",
    target: "healthy",
    ref: { path: RA, from: 732, line: 752 },
  },
  // ---------- OpenZeppelin smart accounts (the Parachute policy, contracts/oz/policy) ----------
  {
    id: "9a",
    group: 9,
    title: "Name the pool rule for a PUSD transfer",
    attempt: "Call the PUSD token's transfer from the healthy OpenZeppelin account to the attacker, with an AuthPayload naming the account's Parachute pool rule and no signers.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 395, line: 398 },
  },
  {
    id: "9b",
    group: 9,
    title: "Name the debt rule for pool.submit",
    attempt: "Call pool.submit(account, account, account, [Repay 1 PUSD]) for the healthy OpenZeppelin account, naming its Parachute debt rule for the submit and for the pull.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 699, line: 703 },
  },
  {
    id: "9c",
    group: 9,
    title: "Use the owner's rule without the owner",
    attempt: "Call the PUSD token's transfer from the healthy OpenZeppelin account to the attacker, naming the account's Default rule (its owner's) with no signature.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 356, line: 360 },
  },
  {
    id: "9d",
    group: 9,
    title: "Name a rule the account does not have",
    attempt: "Call the PUSD token's transfer from the healthy OpenZeppelin account to the attacker, naming rule 9, which the account never made.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 390, line: 393 },
  },
  {
    id: "10",
    group: 10,
    title: "Bring your own signer",
    attempt: "Call the PUSD token's transfer from the healthy OpenZeppelin account to the attacker, naming the debt rule and the attacker as a Delegated signer of it.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 706, line: 709 },
  },
  {
    id: "11a",
    group: 11,
    title: "Remove a Parachute rule through itself",
    attempt: "Call remove_context_rule(pool rule) on the healthy OpenZeppelin account, authorized through that same pool rule.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 712, line: 715 },
  },
  {
    id: "11b",
    group: 11,
    title: "Upgrade the account through a Parachute rule",
    attempt: "Call upgrade(the attacker's wasm hash) on the healthy OpenZeppelin account, authorized through its pool rule.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 718, line: 722 },
  },
  {
    id: "11c",
    group: 11,
    title: "Lift the owner's pause through a Parachute rule",
    attempt: "Call the policy's set_paused(account, false) for the paused OpenZeppelin account, authorized through its pool rule instead of its owner.",
    target: "ozPaused",
    ref: { path: OZ_TEST, from: 725, line: 731 },
  },
  {
    id: "12a",
    group: 12,
    title: "Take PUSD through the debt rule",
    attempt: "Call the PUSD token's transfer from the healthy OpenZeppelin account to the attacker through its Parachute debt rule, with no rescue in progress.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 350, line: 353 },
    next: {
      expect: E.PolicyWrongFeeRecipient,
      ref: { path: OZ_TEST, from: 782, line: 789 },
      text: "Inside a rescue the policy lets the fee go only to the keeper the guard armed, after the repay; any other recipient is refused.",
    },
  },
  {
    id: "12b",
    group: 12,
    title: "Smuggle a Borrow through the pool rule",
    attempt: "Call pool.submit for the healthy OpenZeppelin account with a 1 PUSD Repay and a 100 PUSD Borrow, through its Parachute pool and debt rules.",
    target: "ozHealthy",
    ref: { path: OZ_TEST, from: 746, line: 751 },
    next: {
      expect: E.PolicyWrongRequestType,
      ref: { path: OZ_TEST, from: 774, line: 779 },
      text: "Inside a rescue the policy accepts only Repay requests (and a Delete of the account's own auction); a Borrow is refused.",
    },
  },
  {
    id: "12c",
    group: 12,
    title: "Replay an OpenZeppelin rescue",
    attempt: "Take the newest rescue of an OpenZeppelin account that landed on testnet and send its repay again through the account's Parachute rules.",
    target: "ozReplay",
    ref: { path: OZ_TEST, from: 377, line: 383 },
    alts: [
      { code: 702, ref: { path: OZ_TEST, from: 805, line: 814 } },
      { code: 711, ref: { path: OZ_TEST, from: 300, line: 304 } },
    ],
    next: {
      expect: E.PolicyRepayUsed,
      ref: { path: OZ_TEST, from: 300, line: 304 },
      text: "Even in the rescue's own ledger, a second repay is refused: the policy approves one repay per arm, as the delegate does.",
    },
  },
  {
    id: "13",
    group: 13,
    title: "Rescue a paused OpenZeppelin account",
    attempt: "Call guard.rescue on the paused OpenZeppelin account for its quoted amount (fee 0), with the AuthPayload a keeper sends (no signers, the policy's two rule ids).",
    target: "ozPaused",
    ref: { path: OZ_TEST, from: 830, line: 835 },
    also: [{ path: OZ_TEST, from: 453, line: 458 }],
  },
];

/** What the simulation returned. */
export type Outcome = {
  /** the simulation failed (the chain would refuse the transaction) */
  refused: boolean;
  /** contract errors in the simulation's diagnostic events (contract id and code), innermost first */
  errors: NamedError[];
  /** the host's "failed account authentication with error" event: the account and what its __check_auth returned */
  authFailure?: { account: string; code?: number; error: string };
  /** the host's "Unauthorized function call for address" event: the address that had no authorization */
  unauthorized?: string;
  /** the host's error, e.g. `Error(Contract, #302)` or `Error(Auth, InvalidAction)` */
  host?: string;
  /** host text on error events */
  messages: string[];
  /** first line of the RPC's error text, or why there was no refusal */
  raw: string;
  latestLedger: number;
};

/**
 * The parts of a failed simulation's diagnostic events that name a refusal:
 * the contract errors (an `error` event whose second topic is
 * Error(Contract, #N), from the contract that raised it or passed it up),
 * the host's "failed account authentication with error" event (data:
 * message, account, the error __check_auth returned) and its "Unauthorized
 * function call for address" event (data: message, address).
 */
export function diagnose(events: xdr.DiagnosticEvent[], namer: ErrorNamer): Pick<Outcome, "errors" | "authFailure" | "unauthorized"> {
  const all = namer.fromEvents(events);
  // An account passes its delegate's error up as its own code (the host
  // reports it once per frame); keep the delegate's named copy only.
  const errors = all.filter((e) => !(e.name.includes("::unknown #") && all.some((x) => x !== e && x.code === e.code)));
  let authFailure: Outcome["authFailure"];
  let unauthorized: string | undefined;
  for (const d of events) {
    const ev = d.event;
    if (ev.body.type !== "v0") continue;
    const [t0, t1] = ev.body.v0.topics;
    if (!t0 || t0.type !== "scvSymbol" || t0.value.toString() !== "error" || !t1 || t1.type !== "scvError" || t1.value.type !== "sceAuth") continue;
    let data: unknown;
    try {
      data = scValToNative(ev.body.v0.data);
    } catch {
      continue;
    }
    if (!Array.isArray(data) || typeof data[0] !== "string") continue;
    if (data[0] === "failed account authentication with error" && typeof data[1] === "string") {
      const err = data[2] as { type?: string; code?: number; value?: string } | undefined;
      const code = err?.type === "contract" && typeof err.code === "number" ? err.code : undefined;
      authFailure ??= { account: data[1], code, error: code !== undefined ? `Error(Contract, #${code})` : `Error(${err?.type ?? "?"}, ${err?.value ?? err?.code ?? "?"})` };
    } else if (data[0] === "Unauthorized function call for address" && typeof data[1] === "string") {
      unauthorized ??= data[1];
    }
  }
  return { errors, authFailure, unauthorized };
}

export type AttackResult = {
  info: AttackInfo;
  expected: Expect;
  /** the contract expected to raise the error, or for a host refusal the address expected to be named as unauthorized */
  expectedFrom: { id: string; role: string };
  /** the test cited for this result (attack 6b cites by the code the chain returned) */
  ref: TestRef;
  /** the headline: "Refused", "Refused, but not as expected" or "NOT refused", and what was refused with */
  headline: { tag: string; error: string };
  /** under "Chain said": what the diagnostic events carry */
  events: string;
  /** when the events do not name the expected reason: that the test proves it */
  unshown?: string;
  /** one plain sentence on why it failed */
  why: string;
  /** the call that was simulated */
  call: string;
  /** how it was authorized */
  auth: string;
  outcome: Outcome;
  /** the chain showed the expected refusal: its diagnostic events carry the expected error from the expected contract */
  ok: boolean;
};

/**
 * True when the chain showed the expected refusal. A contract error must be
 * in the diagnostic events with its code and name, raised by `from` when
 * given. A host refusal must be the host's error, with no contract code from
 * our own contracts (1xx account, 2xx delegate, 3xx guard), and the events
 * must name `from` (when given) as the address with no authorization.
 */
export function matches(o: Outcome, e: Expect, from?: string): boolean {
  if (!o.refused) return false;
  if (e.kind === "contract") return o.errors.some((x) => x.code === e.code && x.name === e.name && (!from || x.contract === from));
  return o.host === e.text && !o.errors.some((x) => x.code >= 100 && x.code < 400) && (!from || o.unauthorized === from);
}

const AUTH_FAILURE = "Error(Auth, InvalidAction)";

/** The tag of a refusal whose reason the chain did not show: not counted, and not shown as "Refused". */
export const UNVERIFIED = "Refused, reason not shown";
const NOT_AS_EXPECTED = "Refused, but not as expected";
/** Every tag a result can carry (the narrow-screen e2e lays out the longest). */
export const HEADLINE_TAGS = ["Refused", UNVERIFIED, NOT_AS_EXPECTED, "NOT refused"] as const;

/**
 * The headline, and for a result that does not count the note under it.
 * Expected and shown: "Refused" with the expected error. The events name
 * another code: "Refused" with that error, and the note says it is not the
 * expected one. An auth failure whose events name no other code: "Refused,
 * reason not shown", and the note says the test proves the reason.
 */
export function headlineFor(o: Outcome, e: Expect, ok: boolean): { headline: { tag: string; error: string }; unshown?: string } {
  if (!o.refused) return { headline: { tag: "NOT refused", error: o.raw } };
  if (ok) return { headline: { tag: "Refused", error: e.kind === "contract" ? `${e.name} (${e.code})` : e.text } };
  const other = o.errors.find((x) => e.kind !== "contract" || x.code !== e.code);
  if (other) {
    return {
      headline: { tag: "Refused", error: `${other.name} (${other.code})` },
      unshown: `The events name ${other.name} (${other.code}) from ${other.role === "unknown contract" ? short(other.contract) : `the ${other.role.replace(/_/g, " ")} ${short(other.contract)}`}, not the expected ${expectText(e)}, so this result is not counted.`,
    };
  }
  if (o.host === AUTH_FAILURE) {
    return {
      headline: { tag: UNVERIFIED, error: "auth failure" },
      unshown: `The diagnostic events do not name the contract error behind it. The specific reason, ${expectText(e)}, is what the test proves.`,
    };
  }
  return { headline: { tag: NOT_AS_EXPECTED, error: primaryError(o, e) } };
}

/** The error to show first: the expected one when present. */
export function primaryError(o: Outcome, e: Expect): string {
  if (!o.refused) return "not refused";
  if (e.kind === "contract") {
    const hit = o.errors.find((x) => x.code === e.code && x.name === e.name) ?? o.errors[0];
    if (hit) return `${hit.name} (${hit.code})`;
  }
  return o.host ?? o.raw;
}

/**
 * Replay of a landed rescue's repay through the rescue delegate. A paused
 * account refuses delegation first (contracts/account `__check_auth`).
 * Otherwise the delegate looks up the arm: none (temporary storage, ARM_TTL 100
 * ledgers, expired) is NotArmed; one from an earlier ledger than the
 * simulation's is ArmStale; one from the simulation's own ledger (the rescue
 * landed in the RPC's latest ledger) passes that check, and the rescue already
 * used it: ArmConsumed.
 */
/** "the rescue delegate CC55...R2JV" for a named error's contract. */
function roleText(e: NamedError): string {
  const role = e.role === "rescue_delegate" ? "rescue delegate" : e.role === "oz_policy" ? "Parachute policy" : e.role;
  return `the ${role} ${short(e.contract)}`;
}

/** One line on what the diagnostic events carry, for under "Chain said". */
export function eventsLine(o: Outcome, e: Expect, owner?: string): string {
  if (!o.refused) return "Diagnostic events: nothing refused.";
  const hit = (e.kind === "contract" && o.errors.find((x) => x.code === e.code && x.name === e.name)) || o.errors[0];
  if (hit) {
    const inAuth = o.authFailure && o.authFailure.code === hit.code;
    const tail = inAuth ? ` inside __check_auth; the host then failed authentication for ${short(o.authFailure!.account)} with ${o.authFailure!.error}` : "";
    return `Diagnostic events: ${hit.name} (${hit.code}) raised by ${roleText(hit)}${tail}.`;
  }
  if (o.unauthorized) {
    const who = owner && o.unauthorized === owner ? " (the account's owner)" : "";
    return `Diagnostic events: no contract error; inside the account's __check_auth the host reports "Unauthorized function call for address" for ${short(o.unauthorized)}${who}.`;
  }
  if (o.authFailure) return `Diagnostic events: the host failed authentication for ${short(o.authFailure.account)} with ${o.authFailure.error}, and no event names a contract error.`;
  return "Diagnostic events: no event names a contract error.";
}

export function replayExpect(paused: boolean, arm: { ledger: number } | null | undefined, simLedger?: number): Expect {
  if (paused) return E.Paused;
  if (!arm) return E.NotArmed;
  return simLedger !== undefined && arm.ledger === simLedger ? E.ArmConsumed : E.ArmStale;
}

/** The delegate's replay refusals: each proves a used arm cannot repay again. */
export const REPLAY_REFUSALS: readonly Expect[] = [E.NotArmed, E.ArmStale, E.ArmConsumed];

const VALID_FOR_LEDGERS = 60;
const MAX_FEE_BPS = 200n;
const NEEDED_SLACK_BPS = 100n;
const short = (a: string): string => `${a.slice(0, 4)}...${a.slice(-4)}`;
const pusd = (v: bigint): string => `${fmt7(v)} PUSD`;

function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

function hostOp(contract: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[] = []): xdr.Operation {
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
  );
  return Operation.invokeHostFunction({ func, auth });
}

/** An OZ account's entry: its signature is an AuthPayload naming `signers` (as Delegated) and one rule id per context (oz.ts). */
function ozEntry(addr: string, root: xdr.SorobanAuthorizedInvocation, validUntil: number, ruleIds: number[], signers: string[] = []): xdr.SorobanAuthorizationEntry {
  return accountEntry(addr, root, validUntil, ozAuthPayload(signers.map(ozDelegated), ruleIds));
}

/** An address-credentials entry for `addr` with a fresh nonce and a Void signature (contracts/account `type Signature = ()`). */
function accountEntry(addr: string, root: xdr.SorobanAuthorizedInvocation, validUntil: number, signature: xdr.ScVal = xdr.ScVal.scvVoid()): xdr.SorobanAuthorizationEntry {
  // nonce is an int64 bigint in SDK 17.4 (xdr/generated/soroban-address-credentials.d.ts:7)
  const nonce = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0);
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: new Address(addr).toScAddress(), nonce, signatureExpirationLedger: validUntil, signature }),
    ),
    rootInvocation: root,
  });
}

function firstLine(s: string): string {
  return s.split("\n").find((l) => l.trim())?.trim() ?? s;
}

/** Runs the attacks against the live targets, simulate only. */
export class Breaker {
  readonly namer: ErrorNamer;
  private readonly c: Chain;
  private readonly st: Deployment;
  private readonly t: BreakTargets;
  readonly attacker: string;

  constructor(c: Chain, st: Deployment, targets: BreakTargets, attacker: string) {
    this.c = c;
    this.st = st;
    this.t = targets;
    this.attacker = attacker;
    this.namer = new ErrorNamer(st);
    this.namer.addAccount(targets.healthy.account, "healthy target account");
    this.namer.addAccount(targets.paused.account, "paused target account");
    if (targets.replay) this.namer.addAccount(targets.replay.account, "replayed account");
    if (targets.oz) {
      this.namer.addOzAccount(targets.oz.healthy.account, "healthy OpenZeppelin target");
      this.namer.addOzAccount(targets.oz.paused.account, "paused OpenZeppelin target");
      if (targets.oz.replay) this.namer.addOzAccount(targets.oz.replay.account, "replayed OpenZeppelin account");
    }
    if (st.contracts.guard !== targets.guard || st.contracts.rescue_delegate !== targets.rescueDelegate || st.contracts.pool !== targets.pool) {
      throw new Error("deployments/break-targets.json was made for another guard, pool or delegate: run npm run setup:break again");
    }
  }

  /** The OZ targets, checked against this deployment's guard and policy. */
  private get oz(): OzTargets {
    const o = this.t.oz;
    if (!o) throw new Error("deployments/break-targets.json has no OpenZeppelin targets: run npm run setup:break -- --oz");
    if (o.policy !== this.st.contracts.oz_policy || o.guard !== this.st.contracts.guard || o.pool !== this.st.contracts.pool) {
      throw new Error("the OpenZeppelin targets in deployments/break-targets.json were made for another policy, guard or pool: run npm run setup:break -- --oz again");
    }
    return o;
  }

  /** `account`'s OZ entry for `root`, naming `ruleIds` and `signers` (Delegated). */
  private async ozEntry(account: string, root: xdr.SorobanAuthorizedInvocation, ruleIds: number[], signers: string[] = []): Promise<xdr.SorobanAuthorizationEntry> {
    return ozEntry(account, root, await this.validUntil(), ruleIds, signers);
  }

  /** pool.submit(account, account, account, reqs) for an OZ account, with the pull of any repay as a sub-invocation, naming `ruleIds`. */
  private async ozSubmit(account: string, reqs: { type: number; asset: string; amount: bigint }[], ruleIds: number[]): Promise<Outcome> {
    const args = [sv.addr(account), sv.addr(account), sv.addr(account), sv.vec(reqs.map((r) => request(r.type, r.asset, r.amount)))];
    const repay = reqs.filter((r) => r.type === REQ.REPAY).reduce((a, r) => a + r.amount, 0n);
    const subs = repay > 0n ? [invocation(this.pusdSac, "transfer", [sv.addr(account), sv.addr(this.t.pool), sv.i128(repay)])] : [];
    return this.enforce(this.t.pool, "submit", args, [await this.ozEntry(account, invocation(this.t.pool, "submit", args, subs), ruleIds)]);
  }

  /** PUSD.transfer(account, attacker, 1 PUSD) from an OZ account, naming `ruleIds` and `signers`. */
  private async ozTransfer(account: string, ruleIds: number[], signers: string[] = []): Promise<Outcome> {
    const args = [sv.addr(account), sv.addr(this.attacker), sv.i128(S7)];
    return this.enforce(this.pusdSac, "transfer", args, [await this.ozEntry(account, invocation(this.pusdSac, "transfer", args), ruleIds, signers)]);
  }

  private get pusdSac(): string {
    return this.st.assets.pusd!.sac;
  }

  private async simulate(op: xdr.Operation, mode: rpc.Api.SimulationAuthMode): Promise<rpc.Api.SimulateTransactionResponse> {
    const source = await this.c.server.getAccount(this.attacker);
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.c.passphrase }).addOperation(op).setTimeout(60).build();
    return this.c.server.simulateTransaction(tx, undefined, mode);
  }

  private outcome(sim: rpc.Api.SimulateTransactionResponse): Outcome {
    if (rpc.Api.isSimulationError(sim)) {
      const events = sim.events ?? [];
      const host = /HostError: (Error\([A-Za-z]+, [#A-Za-z0-9]+\))/.exec(sim.error)?.[1];
      return { refused: true, ...diagnose(events, this.namer), host, messages: hostMessages(events), raw: firstLine(sim.error), latestLedger: sim.latestLedger };
    }
    if (rpc.Api.isSimulationRestore(sim)) {
      return { refused: false, errors: [], messages: [], raw: "the simulation asks to restore archived entries first; nothing was refused", latestLedger: sim.latestLedger };
    }
    return { refused: false, errors: [], messages: [], raw: "the simulation succeeded: the chain would accept this", latestLedger: sim.latestLedger };
  }

  /** Enforce-mode simulation of `contract.fn(args)` with the given auth entries. */
  private async enforce(contract: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[]): Promise<Outcome> {
    return this.outcome(await this.simulate(hostOp(contract, fn, args, auth), "enforce"));
  }

  private async validUntil(): Promise<number> {
    return (await this.c.server.getLatestLedger()).sequence + VALID_FOR_LEDGERS;
  }

  /** `account`'s entry for `root`, with the rescue delegate attached (as keepers send it). */
  private async delegated(account: string, root: xdr.SorobanAuthorizedInvocation): Promise<xdr.SorobanAuthorizationEntry> {
    const until = await this.validUntil();
    return buildWithDelegatesEntry({ entry: accountEntry(account, root, until), validUntilLedgerSeq: until, delegates: [{ address: this.t.rescueDelegate }] });
  }

  /** A delegated pool.submit(from, spender, to, requests) for `account`, with the token pull of any repay as a sub-invocation. */
  private async submit(account: string, from: string, spender: string, to: string, reqs: { type: number; asset: string; amount: bigint }[]): Promise<Outcome> {
    const args = [sv.addr(from), sv.addr(spender), sv.addr(to), sv.vec(reqs.map((r) => request(r.type, r.asset, r.amount)))];
    const repay = reqs.filter((r) => r.type === REQ.REPAY).reduce((a, r) => a + r.amount, 0n);
    const subs = repay > 0n ? [invocation(this.pusdSac, "transfer", [sv.addr(account), sv.addr(this.t.pool), sv.i128(repay)])] : [];
    const root = invocation(this.t.pool, "submit", args, subs);
    return this.enforce(this.t.pool, "submit", args, [await this.delegated(account, root)]);
  }

  /** guard.rescue(account, attacker, amount, fee) with no account authorization: the guard's checks run first. */
  private rescueCall(account: string, amount: bigint, fee: bigint): { args: xdr.ScVal[]; text: string } {
    return {
      args: [sv.addr(account), sv.addr(this.attacker), sv.i128(amount), sv.i128(fee)],
      text: `guard.rescue(${short(account)}, attacker ${short(this.attacker)}, amount ${pusd(amount)}, fee ${pusd(fee)})`,
    };
  }

  private quote(account: string): Promise<Quote> {
    return view<Quote>(this.c, this.t.guard, "quote", [sv.addr(account)]);
  }

  async run(id: string): Promise<AttackResult> {
    const info = ATTACKS.find((a) => a.id === id);
    if (!info) throw new Error(`no attack ${id}`);
    const H = this.t.healthy.account;
    const P = this.t.paused.account;
    const guard = this.t.guard;
    const policy = this.st.contracts.oz_policy;
    const role = (id: string): { id: string; role: string } => ({
      id,
      role:
        id === guard
          ? "guard"
          : id === this.t.rescueDelegate
            ? "rescue delegate"
            : id === this.t.owner
              ? "account's owner"
              : policy && id === policy
                ? "Parachute policy"
                : info.target.startsWith("oz")
                  ? "OpenZeppelin account"
                  : "account",
    });
    // The contract expected to raise each code: the OpenZeppelin account
    // (3000-3018), the Parachute policy (7xx), the guard (3xx), the rescue
    // delegate (2xx) or the attacked account (1xx); for 8a, the owner as the
    // address the host names as unauthorized.
    const fromFor = (e: Expect, account: string) =>
      role(
        e.kind === "host"
          ? this.t.owner
          : e.code >= 3000
            ? account
            : e.code >= 700 && e.code < 800
              ? (policy ?? "")
              : e.code >= 300
                ? guard
                : e.code >= 200
                  ? this.t.rescueDelegate
                  : account,
      );
    const done = (expected: Expect, why: string, call: string, auth: string, outcome: Outcome, account = H): AttackResult => {
      const expectedFrom = fromFor(expected, account);
      const ok = matches(outcome, expected, expectedFrom.id);
      // Cite by the code the chain returned where the attack has a second test for it (6b).
      const shown = outcome.errors.find((x) => x.contract === expectedFrom.id)?.code;
      const ref = info.alts?.find((a) => a.code === shown)?.ref ?? info.ref;
      return { info, expected, expectedFrom, ref, ...headlineFor(outcome, expected, ok), events: eventsLine(outcome, expected, this.t.owner), why, call, auth, outcome, ok };
    };
    const viaDelegate = "the account's entry with its rescue delegate attached (CAP-71 delegated auth), as keepers send it";

    switch (id) {
      case "1": {
        const hf = await view<bigint>(this.c, guard, "health", [sv.addr(H)]);
        const c = this.rescueCall(H, 100n * S7, 0n);
        const o = await this.enforce(guard, "rescue", c.args, []);
        return done(E.HfAboveTrigger, `The guard measured this loan's HF at ${fmt7(hf)}, above its ${this.t.healthy.trigger} trigger, and refuses any rescue before it touches the pool.`, c.text, "none needed: the guard refuses first", o);
      }
      case "2": {
        const q = await this.quote(P);
        const fee = (q.amount * MAX_FEE_BPS) / 10_000n + 1n;
        const c = this.rescueCall(P, q.amount, fee);
        const o = await this.enforce(guard, "rescue", c.args, []);
        return done(
          E.FeeAboveBound,
          `The guard sets the fee bound from its own curve at the HF it measures (${q.fee_bps} bps here, so at most ${pusd(q.max_fee)}, and never above 2%), so a fee of ${pusd(fee)} is refused before anything is armed.`,
          c.text,
          "none needed: the guard refuses first",
          o,
        );
      }
      case "3": {
        const q = await this.quote(P);
        const bound = (q.needed_amount * (10_000n + NEEDED_SLACK_BPS)) / 10_000n;
        // The test goes one stroop over (rescue_auth.rs:140). Live, interest
        // raises the needed repay by a few stroops between the quote and the
        // simulation, so the attacker goes 1 PUSD over to stay over.
        const amount = bound + S7;
        const c = this.rescueCall(P, amount, 0n);
        const o = await this.enforce(guard, "rescue", c.args, []);
        return done(
          E.AboveNeeded,
          `The guard computes the repay that reaches the target (${pusd(q.needed_amount)}) and allows at most 1% more (${pusd(bound)}), so ${pusd(amount)} is refused.`,
          c.text,
          "none needed: the guard refuses first",
          o,
        );
      }
      case "4a": {
        const amount = 10n * S7;
        const o = await this.submit(H, H, H, this.attacker, [{ type: REQ.REPAY, asset: this.pusdSac, amount }]);
        return done(
          E.WrongParties,
          "The delegate approves a submit only when the account is from, spender and to at once, so naming the attacker as `to` (where Blend sends any refund) is refused.",
          `pool.submit(from ${short(H)}, spender ${short(H)}, to attacker ${short(this.attacker)}, [Repay ${pusd(amount)}])`,
          viaDelegate,
          o,
        );
      }
      case "4b": {
        const amount = S7;
        const args = [sv.addr(H), sv.addr(this.attacker), sv.i128(amount)];
        const entry = await this.delegated(H, invocation(this.pusdSac, "transfer", args));
        const o = await this.enforce(this.pusdSac, "transfer", args, [entry]);
        return done(
          E.NotArmed,
          "Only the guard arms the delegate, and only inside a rescue it is running, so with no arm the delegate approves no fee transfer at all.",
          `PUSD.transfer(${short(H)}, attacker ${short(this.attacker)}, ${pusd(amount)})`,
          viaDelegate,
          o,
        );
      }
      case "5a":
      case "5b": {
        const extra = id === "5a" ? { type: REQ.BORROW, asset: this.pusdSac, amount: 100n * S7 } : { type: REQ.WITHDRAW_COLLATERAL, asset: this.st.assets.xlm!.sac, amount: 100n * S7 };
        const o = await this.submit(H, H, H, H, [{ type: REQ.REPAY, asset: this.pusdSac, amount: S7 }, extra]);
        const label = id === "5a" ? `Borrow ${pusd(extra.amount)}` : `WithdrawCollateral ${fmt7(extra.amount)} XLM`;
        return done(
          E.NotArmed,
          "The delegate approves nothing unless the guard armed it in this same ledger, so the smuggled request never gets near the pool.",
          `pool.submit(${short(H)}, ${short(H)}, ${short(H)}, [Repay ${pusd(S7)}, ${label}])`,
          viaDelegate,
          o,
        );
      }
      case "6a": {
        const amount = 10n * S7;
        const o = await this.submit(H, H, H, H, [{ type: REQ.REPAY, asset: this.pusdSac, amount }]);
        return done(
          E.NotArmed,
          "The delegate approves a repay only after the guard armed it in the same ledger; no rescue armed it, so the account's delegated authorization is worth nothing.",
          `pool.submit(${short(H)}, ${short(H)}, ${short(H)}, [Repay ${pusd(amount)}])`,
          viaDelegate,
          o,
        );
      }
      case "6b": {
        const r = await this.replayTarget();
        this.namer.addAccount(r.account, "replayed account");
        const paused = await view<boolean>(this.c, r.account, "paused", []).catch(() => false);
        const arm = await view<{ ledger: number } | null>(this.c, this.t.rescueDelegate, "get_arm", [sv.addr(r.account)]).catch(() => null);
        const o = await this.submit(r.account, r.account, r.account, r.account, [{ type: REQ.REPAY, asset: this.pusdSac, amount: r.sent }]);
        // The arm read and the simulation can fall in different ledgers (the
        // arm expiring, or a new ledger closing in between), so any of the
        // delegate's replay refusals counts; the one it raised is the one shown.
        const raised = paused ? undefined : REPLAY_REFUSALS.find((x) => x.kind === "contract" && o.errors.some((y) => y.contract === this.t.rescueDelegate && y.code === x.code));
        const expected = raised ?? replayExpect(paused, arm, o.latestLedger);
        const at = `the rescue in ledger ${r.ledger} (tx ${r.hash.slice(0, 8)}, ${r.from === "events" ? "the newest the RPC has" : "kept in break-targets.json"})`;
        const why = paused
          ? `The account of ${at} is paused by its owner, so it refuses every delegated entry before the delegate is asked.`
          : expected === E.ArmConsumed
            ? `The simulation ran in the ledger of ${at}, so its arm was still current, but that rescue already used it for its repay: each arm approves one repay.`
            : expected === E.ArmStale
              ? `The arm of ${at} is still stored, but the delegate honours an arm only in the ledger it was set, so the replay is refused as stale.`
              : `The arm of ${at} lived only in that ledger and has expired, so the delegate finds no arm and refuses the replay.`;
        return done(expected, why, `pool.submit(${short(r.account)}, ${short(r.account)}, ${short(r.account)}, [Repay ${pusd(r.sent)}]), the repay of tx ${r.hash.slice(0, 8)} again`, viaDelegate, o, r.account);
      }
      case "7": {
        const q = await this.quote(P);
        const c = this.rescueCall(P, q.amount, 0n);
        // As a keeper does (rescuer.ts prepare): record the account's auth
        // (its entries are not rooted at guard.rescue, so record_allow_nonroot),
        // attach the delegate, then simulate in enforce mode.
        const recorded = await this.simulate(hostOp(guard, "rescue", c.args), "record_allow_nonroot");
        if (!rpc.Api.isSimulationSuccess(recorded) || rpc.Api.isSimulationRestore(recorded) || !recorded.result) {
          return done(E.Paused, "The recording step was refused before the account was asked; see the error.", c.text, viaDelegate, this.outcome(recorded), P);
        }
        const until = recorded.latestLedger + VALID_FOR_LEDGERS;
        const auth = recorded.result.auth.map((e) =>
          e.credentials.type !== "sorobanCredentialsSourceAccount" && Address.fromScAddress((e.credentials.value as xdr.SorobanAddressCredentials).address).toString() === P
            ? buildWithDelegatesEntry({ entry: e, validUntilLedgerSeq: until, delegates: [{ address: this.t.rescueDelegate }] })
            : e,
        );
        const o = await this.enforce(guard, "rescue", c.args, auth);
        return done(
          E.Paused,
          `This rescue passes every guard check (HF ${fmt7(q.hf)} is under the ${this.t.paused.trigger} trigger), but the owner paused rescues and the account refuses every delegated entry before it even asks the delegate.`,
          c.text,
          viaDelegate,
          o,
          P,
        );
      }
      case "8a": {
        const args = [sv.bool(true)];
        const entry = accountEntry(H, invocation(H, "set_paused", args), await this.validUntil());
        const o = await this.enforce(H, "set_paused", args, [entry]);
        return done(
          E.NoOwner,
          "Without a delegate the account's only path is its owner's own signature (owner.require_auth inside __check_auth); no owner entry was sent, so the host refuses the call.",
          `${short(H)}.set_paused(true)`,
          "the account's entry alone, with no owner entry",
          o,
        );
      }
      case "8b": {
        const args = [sv.bool(true)];
        const o = await this.enforce(H, "set_paused", args, [await this.delegated(H, invocation(H, "set_paused", args))]);
        return done(
          E.WrongRoot,
          "The rescue delegate approves only two calls, pool.submit and the PUSD fee transfer; set_paused is neither, so it is refused.",
          `${short(H)}.set_paused(true)`,
          viaDelegate,
          o,
        );
      }
      // ---------- OpenZeppelin smart accounts ----------
      case "9a":
      case "9c":
      case "9d":
      case "10":
      case "12a": {
        const oz = this.oz;
        const A = oz.healthy.account;
        const { pool: PR, debt: DR } = oz.healthy.rules;
        const c = {
          "9a": { ids: [PR], signers: [] as string[], e: E.UnvalidatedContext, auth: `an AuthPayload naming the pool rule (${PR}) and no signers`, why: "OpenZeppelin checks that the rule named for each call covers that call's contract: the pool rule is CallContract(pool), so a PUSD transfer is not in it, before any policy runs." },
          "9c": { ids: [0], signers: [], e: E.UnvalidatedContext, auth: "an AuthPayload naming the Default rule (0, the owner's) and no signers", why: "The Default rule has the owner as its one signer and no policy, so OpenZeppelin requires the owner's signature; none was given." },
          "9d": { ids: [9], signers: [], e: E.ContextRuleNotFound, auth: "an AuthPayload naming rule 9 and no signers", why: "Rule ids are numbered by the account as it makes them; rule 9 does not exist on this account, so OpenZeppelin refuses before reading anything else." },
          "10": { ids: [DR], signers: [this.attacker], e: E.UnauthorizedSigner, auth: `an AuthPayload naming the debt rule (${DR}) and the attacker as a Delegated signer`, why: "OpenZeppelin accepts a signer only if one of the rules named lists it; the Parachute rules list no signers at all, so the attacker's signer is refused before it is asked to sign." },
          "12a": { ids: [DR], signers: [], e: E.PolicyNotArmed, auth: `an AuthPayload naming the debt rule (${DR}) and no signers, as keepers send it`, why: "The debt rule covers PUSD, so OpenZeppelin asks the Parachute policy, and the policy approves nothing unless the guard armed the rescue delegate for this account in this same ledger." },
        }[id as "9a" | "9c" | "9d" | "10" | "12a"];
        const o = await this.ozTransfer(A, c.ids, c.signers);
        return done(c.e, c.why, `PUSD.transfer(${short(A)}, attacker ${short(this.attacker)}, ${pusd(S7)})`, c.auth, o, A);
      }
      case "9b": {
        const oz = this.oz;
        const A = oz.healthy.account;
        const DR = oz.healthy.rules.debt;
        const o = await this.ozSubmit(A, [{ type: REQ.REPAY, asset: this.pusdSac, amount: S7 }], [DR, DR]);
        return done(
          E.UnvalidatedContext,
          "The debt rule is CallContract(PUSD); OpenZeppelin refuses to let it cover a call to the pool, whatever the policy would say.",
          `pool.submit(${short(A)}, ${short(A)}, ${short(A)}, [Repay ${pusd(S7)}])`,
          `an AuthPayload naming the debt rule (${DR}) for the submit and for the pull`,
          o,
          A,
        );
      }
      case "11a":
      case "11b": {
        const oz = this.oz;
        const A = oz.healthy.account;
        const PR = oz.healthy.rules.pool;
        const args = id === "11a" ? [sv.u32(PR)] : [xdr.ScVal.scvBytes(Buffer.alloc(32, 7)), sv.addr(this.attacker)];
        const fn = id === "11a" ? "remove_context_rule" : "upgrade";
        const o = await this.enforce(A, fn, args, [await this.ozEntry(A, invocation(A, fn, args), [PR])]);
        return done(
          E.UnvalidatedContext,
          id === "11a"
            ? "Removing a rule is a call to the account itself, and the pool rule covers only calls to the pool, so it cannot be used to take the protection apart (or anything else); only the owner's rule can."
            : "An upgrade is a call to the account itself, and the pool rule covers only calls to the pool, so a Parachute rule can never swap the account's code; only the owner's rule can.",
          id === "11a" ? `${short(A)}.remove_context_rule(${PR})` : `${short(A)}.upgrade(0x0707...07, attacker ${short(this.attacker)})`,
          `an AuthPayload naming the pool rule (${PR}) and no signers`,
          o,
          A,
        );
      }
      case "11c": {
        const oz = this.oz;
        const P2 = oz.paused.account;
        const PR = oz.paused.rules.pool;
        const args = [sv.addr(P2), sv.bool(false)];
        const o = await this.enforce(oz.policy, "set_paused", args, [await this.ozEntry(P2, invocation(oz.policy, "set_paused", args), [PR])]);
        return done(
          E.UnvalidatedContext,
          "set_paused needs the account's own authorization for a call to the policy, and the pool rule covers only calls to the pool; only the owner's rule can lift the pause.",
          `policy.set_paused(${short(P2)}, false)`,
          `the paused account's entry, an AuthPayload naming its pool rule (${PR}) and no signers`,
          o,
          P2,
        );
      }
      case "12b": {
        const oz = this.oz;
        const A = oz.healthy.account;
        const { pool: PR, debt: DR } = oz.healthy.rules;
        const o = await this.ozSubmit(A, [{ type: REQ.REPAY, asset: this.pusdSac, amount: S7 }, { type: REQ.BORROW, asset: this.pusdSac, amount: 100n * S7 }], [PR, DR]);
        return done(
          E.PolicyNotArmed,
          "The policy reads the guard's arm before it looks at the requests, and no rescue armed it, so the smuggled Borrow never gets near the pool.",
          `pool.submit(${short(A)}, ${short(A)}, ${short(A)}, [Repay ${pusd(S7)}, Borrow ${pusd(100n * S7)}])`,
          `an AuthPayload naming the pool rule (${PR}) and the debt rule (${DR}), as keepers send it`,
          o,
          A,
        );
      }
      case "12c": {
        const r = await this.ozReplayTarget();
        this.namer.addOzAccount(r.account, "replayed OpenZeppelin account");
        const arm = await view<{ ledger: number } | null>(this.c, this.t.rescueDelegate, "get_arm", [sv.addr(r.account)]).catch(() => null);
        const o = await this.ozSubmit(r.account, [{ type: REQ.REPAY, asset: this.pusdSac, amount: r.sent }], [r.rules.pool, r.rules.debt]);
        const refusals = [E.PolicyNotArmed, E.PolicyArmStale, E.PolicyRepayUsed];
        const raised = refusals.find((x) => o.errors.some((y) => y.contract === this.st.contracts.oz_policy && y.code === x.code));
        const expected = raised ?? (!arm ? E.PolicyNotArmed : arm.ledger === o.latestLedger ? E.PolicyRepayUsed : E.PolicyArmStale);
        const at = `the rescue in ledger ${r.ledger} (tx ${r.hash.slice(0, 8)}, ${r.from === "events" ? "the newest the RPC has" : "kept in break-targets.json"})`;
        const why =
          expected === E.PolicyRepayUsed
            ? `The simulation ran in the ledger of ${at}, so its arm was still current, but that rescue already used it: the policy approves one repay per arm.`
            : expected === E.PolicyArmStale
              ? `The arm of ${at} is still stored, but the policy honours an arm only in the ledger it was set, so the replay is refused as stale.`
              : `The arm of ${at} lived only in that ledger and has expired, so the policy finds no arm and refuses the replay.`;
        return done(expected, why, `pool.submit(${short(r.account)}, ${short(r.account)}, ${short(r.account)}, [Repay ${pusd(r.sent)}]), the repay of tx ${r.hash.slice(0, 8)} again`, `an AuthPayload naming the account's pool and debt rules (${r.rules.pool}, ${r.rules.debt}), as keepers send it`, o, r.account);
      }
      case "13": {
        const oz = this.oz;
        const P2 = oz.paused.account;
        const q = await this.quote(P2);
        // fee 0, as attack 7: a fee would need the attacker's own PUSD trustline
        const c = this.rescueCall(P2, q.amount, 0n);
        const rules = await ozRules(this.c, this.attacker, oz.policy, P2);
        if (!rules) throw new Error(`the policy reports no rules for the paused OpenZeppelin target ${P2}: run npm run setup:break -- --oz again`);
        // As a keeper does (rescuer.ts prepare): record the account's auth, give
        // its entries the policy's rule ids with no signers, simulate in enforce mode.
        const recorded = await this.simulate(hostOp(guard, "rescue", c.args), "record_allow_nonroot");
        if (!rpc.Api.isSimulationSuccess(recorded) || rpc.Api.isSimulationRestore(recorded) || !recorded.result) {
          return done(E.PolicyPaused, "The recording step was refused before the account was asked; see the error.", c.text, "the keepers' AuthPayloads", this.outcome(recorded), P2);
        }
        const auth = await ozRescueAuth(recorded.result.auth, { account: P2, rules, pool: this.t.pool, validUntil: recorded.latestLedger + VALID_FOR_LEDGERS, passphrase: this.c.passphrase, fee: 0n });
        const o = await this.enforce(guard, "rescue", c.args, auth);
        const paused = await ozPaused(this.c, this.attacker, oz.policy, P2).catch(() => undefined);
        return done(
          E.PolicyPaused,
          `This rescue passes every guard check (HF ${fmt7(q.hf)} is under the ${oz.paused.trigger} trigger) and the guard arms it, but the owner paused rescues in the policy${paused === false ? " (the policy now reads not paused)" : ""}, and the policy refuses before it looks at the repay.`,
          c.text,
          `the keepers' AuthPayload: no signers, the policy's rule ids [${rules.pool}, ${rules.debt}] for the repay and its pull`,
          o,
          P2,
        );
      }
      default:
        throw new Error(`no builder for attack ${id}`);
    }
  }

  /**
   * The OZ rescue to replay: the newest one the RPC still has whose account
   * runs the OpenZeppelin wasm, has its rules on this deployment's policy and
   * is not paused, else the one kept in break-targets.json.
   */
  async ozReplayTarget(): Promise<{ account: string; hash: string; ledger: number; sent: bigint; rules: { pool: number; debt: number }; from: "events" | "stored" }> {
    const oz = this.oz;
    try {
      const { lines } = await allRescues(this.c, this.st, 0);
      const newest = lines.slice(0, 10);
      const code = await instanceWasm(this.c, [...new Set(newest.map((l) => l.account))]);
      for (const l of newest) {
        if (!this.st.wasm.oz_account || code.get(l.account) !== this.st.wasm.oz_account) continue;
        const rules = await ozRules(this.c, this.attacker, oz.policy, l.account).catch(() => undefined);
        if (!rules) continue;
        const paused = await ozPaused(this.c, this.attacker, oz.policy, l.account).catch(() => true);
        if (!paused) return { account: l.account, hash: l.hash, ledger: l.ledger, sent: l.sent, rules, from: "events" };
      }
    } catch (e) {
      this.c.warn(`attack 12c: could not read rescue events (${e instanceof Error ? e.message : String(e)}); replaying the stored rescue`);
    }
    const r = oz.replay;
    if (!r) throw new Error("no OpenZeppelin rescue on record to replay: run npm run setup:break -- --oz");
    const rules = (await ozRules(this.c, this.attacker, oz.policy, r.account)) ?? { pool: 1, debt: 2 };
    return { account: r.account, hash: r.hash, ledger: r.ledger, sent: BigInt(r.sent), rules, from: "stored" };
  }

  /**
   * The rescue to replay: the newest one the RPC still has whose account runs
   * our account wasm (an OpenZeppelin smart account on the same guard has no
   * rescue delegate to refuse it) and is not paused, else the one kept in
   * break-targets.json.
   */
  async replayTarget(): Promise<{ account: string; hash: string; ledger: number; sent: bigint; from: "events" | "stored" }> {
    try {
      const { lines } = await allRescues(this.c, this.st, 0);
      const newest = lines.slice(0, 10);
      const code = await instanceWasm(this.c, [...new Set(newest.map((l) => l.account))]);
      for (const l of newest) {
        if (code.get(l.account) !== this.st.wasm.account) continue;
        const paused = await view<boolean>(this.c, l.account, "paused", []).catch(() => false);
        if (!paused) return { account: l.account, hash: l.hash, ledger: l.ledger, sent: l.sent, from: "events" };
      }
    } catch (e) {
      // fall through to the stored rescue
      this.c.warn(`attack 6b: could not read rescue events (${e instanceof Error ? e.message : String(e)}); replaying the stored rescue`);
    }
    const r = this.t.replay;
    if (!r) throw new Error("no rescue on record to replay: run npm run setup:break -- --replay <account>");
    return { account: r.account, hash: r.hash, ledger: r.ledger, sent: BigInt(r.sent), from: "stored" };
  }
}
