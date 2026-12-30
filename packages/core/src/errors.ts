// Contract error names, so failures print `GuardError::FeeAboveBound (316)`
// instead of a bare `Error(Contract, #316)`.
//
// Sources:
// - our contracts: contracts/{account,rescue_delegate,guard,migrator,mocks/*}/src/lib.rs
//   and the OpenZeppelin policy contracts/oz/policy/src/lib.rs
// - OpenZeppelin smart accounts: SmartAccountError in OpenZeppelin Contracts for
//   Stellar v0.8.0 packages/accounts/src/smart_account/mod.rs:588-626
// - Blend pool: PoolError in the spec of vendor/blend/v2.0.0/pool_v2.0.0.wasm
//   (`stellar contract info interface --wasm ...`)
// - Stellar Asset Contract: ContractError in soroban-env-host 30.0.1
//   src/builtin_contracts/contract_error.rs:13-29

import { scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { RpcFailure, safeJson, SimFailed, TxFailed } from "./chain.ts";
import type { Deployment } from "./deployment.ts";

type Table = { name: string; codes: Record<number, string> };

const ACCOUNT: Table = { name: "AccountError", codes: { 102: "UnknownDelegate", 103: "Paused" } };
const RESCUE: Table = {
  name: "RescueError",
  codes: {
    201: "NotArmed", 202: "ArmStale", 203: "ArmConsumed", 204: "NoContext", 205: "WrongRoot",
    206: "WrongParties", 207: "WrongRequestType", 208: "WrongAsset", 209: "OverArmed", 210: "BadTransfer",
    211: "UnexpectedContext", 212: "BadArgs", 213: "NonPositive", 215: "WrongFeeRecipient",
    216: "FeeMismatch", 217: "FeeBeforeRepay", 218: "FeeConsumed", 219: "DeleteWithoutRepay",
    220: "WrongAuctionUser", 221: "DuplicateDelete",
  },
};
const GUARD: Table = {
  name: "GuardError",
  codes: {
    301: "NotRegistered", 302: "HfAboveTrigger", 303: "NoDebt", 304: "StalePrice", 305: "NothingToRepay",
    306: "TooManyPositions", 307: "BadConfig", 308: "MissingPrice", 309: "NonPositiveAmount", 310: "AboveCap",
    311: "InsufficientBalance", 312: "AboveNeeded", 313: "MathOverflow", 314: "MathDivByZero",
    315: "NegativeFee", 316: "FeeAboveBound", 317: "RescueTooSmall", 318: "PostHfNotImproved",
    319: "PostHfBelowTrigger", 320: "AuctionDeleteNotAllowed", 321: "BelowMinCollateral",
    322: "BelowBlendHfFloor", 323: "TriggerOutOfRange", 324: "TargetOutOfRange", 325: "CapNotPositive",
  },
};
const ORACLE: Table = { name: "OracleError", codes: { 401: "NonPositivePrice", 402: "LockHeld", 403: "NotHolder", 404: "BadTtl", 405: "HoldExhausted", 406: "UnknownAsset" } };
const MIGRATOR: Table = {
  name: "MigrateError",
  codes: { 601: "NotOwner", 602: "BadAmount", 603: "WalletNotEmpty", 604: "BalanceChanged", 605: "TooManySteps", 606: "EndHfTooLow", 607: "SameAddress", 608: "NotWalletsAccount" },
};
const OZ_POLICY: Table = {
  name: "PolicyError",
  codes: {
    701: "NotInstalled", 702: "NotArmed", 703: "ArmStale", 704: "WrongContext", 705: "WrongParties",
    706: "WrongRequestType", 707: "WrongAsset", 708: "OverArmed", 709: "NonPositive", 710: "BadArgs",
    711: "RepayUsed", 712: "WrongPull", 713: "PullPending", 714: "FeeBeforeRepay", 715: "WrongFeeRecipient",
    716: "FeeMismatch", 717: "FeeUsed", 718: "DeleteWithoutRepay", 719: "WrongAuctionUser",
    720: "DuplicateDelete", 721: "WrongRuleType", 722: "Paused", 723: "AlreadyInstalled", 724: "WrongRule",
  },
};
/** Raised by any OpenZeppelin smart account; its codes (3000, 3002-3018; there is no 3001) are no other contract's here. */
const OZ_ACCOUNT: Table = {
  name: "SmartAccountError",
  codes: {
    3000: "ContextRuleNotFound", 3002: "UnvalidatedContext",
    3003: "ExternalVerificationFailed", 3004: "NoSignersAndPolicies", 3005: "PastValidUntil",
    3006: "SignerNotFound", 3007: "DuplicateSigner", 3008: "PolicyNotFound", 3009: "DuplicatePolicy",
    3010: "TooManySigners", 3011: "TooManyPolicies", 3012: "MathOverflow", 3013: "KeyDataTooLarge",
    3014: "ContextRuleIdsLengthMismatch", 3015: "NameTooLong", 3016: "UnauthorizedSigner",
    3017: "DelegatedSignerIsContextContract", 3018: "SelfDelegatedSigner",
  },
};
const COMET: Table = { name: "CometError", codes: { 501: "BadAmount", 502: "InsufficientBalance" } };
const POOL: Table = {
  name: "PoolError",
  codes: {
    1: "InternalError", 3: "AlreadyInitializedError", 4: "UnauthorizedError", 8: "NegativeAmountError",
    10: "BalanceError", 12: "OverflowError", 1200: "BadRequest", 1201: "InvalidPoolConfigArgs",
    1202: "InvalidReserveMetadata", 1203: "InitNotUnlocked", 1204: "StatusNotAllowed", 1205: "InvalidHf",
    1206: "InvalidPoolStatus", 1207: "InvalidUtilRate", 1208: "MaxPositionsExceeded",
    1209: "InternalReserveNotFound", 1210: "InvalidPrice", 1211: "InvalidLiquidation",
    1212: "AuctionInProgress", 1213: "InvalidLiqTooLarge", 1214: "InvalidLiqTooSmall",
    1215: "InterestTooSmall", 1216: "InvalidBTokenMintAmount", 1217: "InvalidBTokenBurnAmount",
    1218: "InvalidDTokenMintAmount", 1219: "InvalidDTokenBurnAmount", 1220: "ExceededSupplyCap",
    1221: "InvalidBid", 1222: "InvalidLot", 1223: "ReserveDisabled", 1224: "MinCollateralNotMet",
  },
};
const SAC: Table = {
  name: "SacError",
  codes: {
    2: "OperationNotSupportedError", 3: "AlreadyInitializedError", 4: "UnauthorizedError",
    5: "AuthenticationError", 6: "AccountMissingError", 7: "AccountIsNotClassic", 8: "NegativeAmountError",
    9: "AllowanceError", 10: "BalanceError", 11: "BalanceDeauthorizedError", 12: "OverflowError",
    13: "TrustlineMissingError", 14: "InsufficientAccountReserve", 15: "TooManyAccountSubentries",
  },
};

export type NamedError = { contract: string; role: string; code: number; name: string };

export class ErrorNamer {
  private readonly byContract = new Map<string, { role: string; table: Table }>();

  constructor(st: Deployment) {
    const c = st.contracts;
    const add = (id: string | undefined, role: string, table: Table) => id && this.byContract.set(id, { role, table });
    add(c.guard, "guard", GUARD);
    add(c.rescue_delegate, "rescue_delegate", RESCUE);
    add(c.pool, "pool", POOL);
    add(c.demo_oracle, "demo_oracle", ORACLE);
    add(c.mock_comet, "mock_comet", COMET);
    add(c.migrator, "migrator", MIGRATOR);
    add(c.oz_policy, "oz_policy", OZ_POLICY);
    const bp = st.blendTestnetPool;
    add(bp?.migrator, "migrator (Blend TestnetV2)", MIGRATOR);
    add(bp?.oz_policy, "oz_policy (Blend TestnetV2)", OZ_POLICY);
    add(bp?.guard, "guard (Blend TestnetV2)", GUARD);
    add(bp?.rescue_delegate, "rescue_delegate (Blend TestnetV2)", RESCUE);
    add(bp?.pool, "pool (Blend TestnetV2)", POOL);
    for (const [name, u] of Object.entries(st.users)) add(u.account, `${name} account`, ACCOUNT);
    for (const [name, u] of Object.entries(st.demo?.users ?? {})) add(u.account, `demo ${name} account`, ACCOUNT);
    for (const [name, a] of Object.entries(st.assets)) add(a.sac, `${name} SAC`, SAC);
  }

  /** Registers an account contract made after the deployment file was written (the web demo's). */
  addAccount(id: string, role: string): void {
    this.byContract.set(id, { role, table: ACCOUNT });
  }

  /** Registers an OpenZeppelin smart account (drill:oz, /protect). */
  addOzAccount(id: string, role: string): void {
    this.byContract.set(id, { role, table: OZ_ACCOUNT });
  }

  /**
   * Registers an account a keeper is about to rescue, unless the deployment already names it, so an error the account
   * raises is named: a user's account is in no deployment file, and its owner can pause it between the keeper's
   * `paused` read and the rescue's inclusion (AccountError::Paused, 103, from its __check_auth).
   */
  addRescued(id: string, oz: boolean): void {
    if (this.byContract.has(id)) return;
    this.byContract.set(id, oz ? { role: "rescued OpenZeppelin smart account", table: OZ_ACCOUNT } : { role: "rescued account", table: ACCOUNT });
  }

  name(contract: string, code: number): NamedError {
    const hit = this.byContract.get(contract);
    if (!hit && OZ_ACCOUNT.codes[code]) return { contract, role: "OpenZeppelin smart account", code, name: `${OZ_ACCOUNT.name}::${OZ_ACCOUNT.codes[code]}` };
    if (!hit) return { contract, role: "unknown contract", code, name: `#${code}` };
    return { contract, role: hit.role, code, name: `${hit.table.name}::${hit.table.codes[code] ?? `unknown #${code}`}` };
  }

  /** From simulation error text: `contract:C..., topics:[error, Error(Contract, #N)]` lines. */
  fromText(text: string): NamedError[] {
    const out: NamedError[] = [];
    const re = /contract:(C[A-Z2-7]{55})[^\n]*?Error\(Contract, #(\d+)\)/g;
    for (const m of text.matchAll(re)) out.push(this.name(m[1]!, Number(m[2])));
    return dedupe(out);
  }

  /**
   * From the diagnostic events of a failed transaction or simulation: the
   * contract error that failed the call, named once, by the contract that
   * raised it.
   *
   * Only `error` events count (first topic the symbol "error", second the
   * Error); a contract's own events can carry an Error value as a topic too.
   * They are in the order they happened, and the last one is the failure.
   * Walking back from it, each frame that passed the failure up shows the same
   * Error. For a refusal inside __check_auth that Error is the host's
   * Error(Auth, InvalidAction), and the host's "failed account authentication
   * with error" event names the contract error behind it in its data: from
   * there on the walk follows that code. The walk stops at the first event
   * with another Error: an error a contract recovered from (a try_ call that
   * failed, and the caller went on), or an unrelated one, which did not fail
   * the call. Of the events left, the earliest from a contract raised the code
   * (the first, originating one). Empty when the failure carries no contract
   * error (a host refusal such as an unauthorized call).
   */
  fromEvents(events: xdr.DiagnosticEvent[]): NamedError[] {
    type Err = { contract: string | null; key: string; code?: number; dataCode?: number };
    const keyOf = (v: xdr.ScVal): { key: string; code?: number } | null => {
      if (v.type !== "scvError") return null;
      const e = v.value;
      if (e.type === "sceContract") return { key: `contract:${e.value}`, code: Number(e.value) };
      const c = e.value as { name?: string; value?: number } | undefined;
      return { key: `${e.type}:${c?.name ?? c?.value ?? "?"}` };
    };
    const errs: Err[] = [];
    for (const d of events) {
      const ev = d.event;
      if (ev.body.type !== "v0") continue;
      const [t0, t1] = ev.body.v0.topics;
      if (!t0 || t0.type !== "scvSymbol" || t0.value.toString() !== "error" || !t1) continue;
      const k = keyOf(t1);
      if (!k) continue;
      const data = ev.body.v0.data;
      const items = data.type === "scvVec" ? (data.value ?? []) : [data];
      const dataCode = items.map(keyOf).find((x) => x?.code !== undefined)?.code;
      errs.push({ contract: ev.contractId ? StrKey.encodeContract(Buffer.from(ev.contractId.toBytes())) : null, key: k.key, code: k.code, dataCode });
    }
    let cur = errs.at(-1)?.key;
    let origin: Err | undefined;
    for (let i = errs.length - 1; i >= 0 && cur; i--) {
      const e = errs[i]!;
      if (e.key !== cur) break;
      if (e.code !== undefined) {
        if (e.contract) origin = e;
      } else if (e.dataCode !== undefined) cur = `contract:${e.dataCode}`;
    }
    return origin ? [this.name(origin.contract!, origin.code!)] : [];
  }
}

/** A contract that passes a callee's error up (the migrator relaying Blend's
 *  InvalidHf) shows the same code in its own frame, where its table has no name
 *  for it: keep only the frame that names it. */
function relayedDropped(list: NamedError[]): NamedError[] {
  const known = new Set(list.filter((e) => !/unknown #|^#/.test(e.name.split("::").at(-1)!)).map((e) => e.code));
  return list.filter((e) => !(known.has(e.code) && /unknown #|^#/.test(e.name.split("::").at(-1)!)));
}

function dedupe(list: NamedError[]): NamedError[] {
  const seen = new Set<string>();
  return list.filter((e) => {
    const k = `${e.contract}:${e.code}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The host's own text on `error` diagnostic events (first string of the data), deduplicated. */
export function hostMessages(events: xdr.DiagnosticEvent[]): string[] {
  const out: string[] = [];
  for (const d of events) {
    const ev = d.event;
    if (ev.body.type !== "v0") continue;
    const t0 = ev.body.v0.topics[0];
    if (!t0 || t0.type !== "scvSymbol" || t0.value.toString() !== "error") continue;
    let data: unknown;
    try {
      data = scValToNative(ev.body.v0.data);
    } catch {
      continue;
    }
    const msg = typeof data === "string" ? data : Array.isArray(data) && typeof data[0] === "string" ? data[0] : undefined;
    if (msg && !msg.startsWith("escalating") && !out.includes(msg)) out.push(msg);
  }
  return out;
}

export const fmtErrors = (list: NamedError[]): string =>
  list.length === 0 ? "(no contract error in the diagnostic events)" : list.map((e) => `${e.name} (${e.code}) from ${e.role}`).join("; ");

/** Contract error codes carried by a failed simulation or transaction (any contract). */
export function contractCodes(e: unknown): number[] {
  const out = new Set<number>();
  if (e instanceof SimFailed || e instanceof TxFailed) {
    for (const d of e.events) {
      const ev = d.event;
      if (ev.body.type !== "v0") continue;
      for (const t of ev.body.v0.topics) if (t.type === "scvError" && t.value.type === "sceContract") out.add(t.value.value);
    }
  }
  const text = e instanceof SimFailed ? e.text : e instanceof Error ? e.message : "";
  for (const m of text.matchAll(/Error\(Contract, #(\d+)\)/g)) out.add(Number(m[1]));
  return [...out];
}

/** The host's own one-line summary from a simulation error, e.g. "HostError: Error(Auth, InvalidAction)". */
function hostErrorLine(text: string): string | undefined {
  return text.split("\n").map((l) => l.trim()).find((l) => /^HostError:/.test(l));
}

/**
 * One line for any failure, never "[object Object]":
 * - failed simulations and transactions: the label, the RPC result code, every
 *   contract error by name (with a namer) or by code, and the host's own messages
 *   from the diagnostic events
 * - RPC failures: method, JSON-RPC code or HTTP status, and message (RpcFailure)
 * - other Errors: the message, then its cause
 * - anything else thrown: JSON
 */
/**
 * Host refusals that depend on the ledger a transaction lands in, not on what
 * it asks for: a footprint or instruction count that held in simulation but
 * not one ledger later, a refundable fee short by a rent change, a sequence or
 * time bound that moved. Worth planning again and resending. Anything a
 * contract refused by code (a migrator EndHfTooLow 606, Blend's
 * AuctionInProgress 1212) is not: it would fail the same way again.
 */
const TRANSIENT = /outside of the footprint|exceeds amount specified|ResourceLimitExceeded|InsufficientRefundableFee|txBadSeq|txTooLate|TRY_AGAIN_LATER/;

/** A failed transaction that may succeed if planned again from fresh state and resent (see TRANSIENT). */
export function retryableTxFailure(e: unknown): boolean {
  if (!(e instanceof TxFailed)) return false;
  if (contractCodes(e).length) return false;
  return TRANSIENT.test(`${e.message} ${hostMessages(e.events).join(" ")}`);
}

export function describeError(e: unknown, namer?: ErrorNamer): string {
  if (e instanceof SimFailed || e instanceof TxFailed) {
    const head = e.message.split("\n")[0]!;
    const named = namer ? relayedDropped(dedupe([...namer.fromEvents(e.events), ...(e instanceof SimFailed ? namer.fromText(e.text) : [])])) : [];
    const codes = named.length ? fmtErrors(named) : contractCodes(e).map((c) => `Error(Contract, #${c})`).join("; ");
    const host = hostMessages(e.events);
    const hostLine = e instanceof SimFailed ? hostErrorLine(e.text) : undefined;
    const parts = [codes || hostLine, host.length ? `host: ${host.slice(0, 2).join(" / ")}` : undefined].filter(Boolean);
    return parts.length ? `${head}: ${parts.join("; ")}` : head;
  }
  if (e instanceof RpcFailure) return e.message;
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const c = cause === undefined ? "" : ` (cause: ${cause instanceof Error ? cause.message : safeJson(cause)})`;
    return `${e.message.split("\n")[0]}${c}`;
  }
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { code?: unknown; message?: unknown };
    return `error${o.code === undefined ? "" : ` ${String(o.code)}`}: ${String(o.message)}`;
  }
  return typeof e === "string" ? e : safeJson(e);
}
