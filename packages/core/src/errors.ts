// Contract error names, so failures print `GuardError::FeeAboveBound (316)`
// instead of a bare `Error(Contract, #316)`.
//
// Sources:
// - our contracts: contracts/{account,rescue_delegate,guard,mocks/*}/src/lib.rs
// - Blend pool: PoolError in the spec of vendor/blend/v2.0.0/pool_v2.0.0.wasm
//   (`stellar contract info interface --wasm ...`)
// - Stellar Asset Contract: ContractError in soroban-env-host 30.0.1
//   src/builtin_contracts/contract_error.rs:13-29

import { scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import type { Deployment } from "./deployment.ts";

type Table = { name: string; codes: Record<number, string> };

const ACCOUNT: Table = { name: "AccountError", codes: { 101: "MissingSignature", 102: "UnknownDelegate" } };
const RESCUE: Table = {
  name: "RescueError",
  codes: {
    201: "NotArmed", 202: "ArmStale", 203: "ArmConsumed", 204: "NoContext", 205: "WrongRoot",
    206: "WrongParties", 207: "WrongRequestType", 208: "WrongAsset", 209: "OverArmed", 210: "BadTransfer",
    211: "UnexpectedContext", 212: "BadArgs", 213: "NonPositive", 215: "WrongFeeRecipient",
    216: "FeeMismatch", 217: "FeeBeforeRepay", 218: "FeeConsumed",
  },
};
const GUARD: Table = {
  name: "GuardError",
  codes: {
    301: "NotRegistered", 302: "HfAboveTrigger", 303: "NoDebt", 304: "StalePrice", 305: "NothingToRepay",
    306: "TooManyPositions", 307: "BadConfig", 308: "MissingPrice", 309: "NonPositiveAmount", 310: "AboveCap",
    311: "InsufficientBalance", 312: "AboveNeeded", 313: "MathOverflow", 314: "MathDivByZero",
    315: "NegativeFee", 316: "FeeAboveBound",
  },
};
const ORACLE: Table = { name: "OracleError", codes: { 401: "NonPositivePrice" } };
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
    for (const [name, u] of Object.entries(st.users)) add(u.account, `${name} account`, ACCOUNT);
    for (const [name, u] of Object.entries(st.demo?.users ?? {})) add(u.account, `demo ${name} account`, ACCOUNT);
    for (const [name, a] of Object.entries(st.assets)) add(a.sac, `${name} SAC`, SAC);
  }

  /** Registers an account contract made after the deployment file was written (the web demo's). */
  addAccount(id: string, role: string): void {
    this.byContract.set(id, { role, table: ACCOUNT });
  }

  name(contract: string, code: number): NamedError {
    const hit = this.byContract.get(contract);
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

  /** From the diagnostic events of a failed transaction. */
  fromEvents(events: xdr.DiagnosticEvent[]): NamedError[] {
    const out: NamedError[] = [];
    for (const d of events) {
      const ev = d.event;
      if (!ev.contractId || ev.body.type !== "v0") continue;
      const contract = StrKey.encodeContract(Buffer.from(ev.contractId.toBytes()));
      for (const t of ev.body.v0.topics) {
        if (t.type === "scvError" && t.value.type === "sceContract") out.push(this.name(contract, t.value.value));
      }
    }
    return dedupe(out);
  }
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
