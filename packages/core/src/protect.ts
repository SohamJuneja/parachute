// "Protect a loan of your own": the logic behind web/src/protect. Browser-safe.
//
// The user's own Parachute account (contracts/account) is owned by their
// wallet's G address. Every action is one transaction whose source is that G
// address, so the wallet signs once (signTransaction): the account's entry has
// a Void signature and the owner's entry for `<account>.__check_auth(payload)`
// uses source-account credentials (chain.ts ownerAuthEntries).
//
// Facts used here:
// - Blend v2.0.0 submit(from, spender, to, requests); request types
//   SupplyCollateral 2, Borrow 4, Repay 5 (pool/src/pool/actions.rs:23-34).
//   A repay above the debt is refunded to `to` (actions.rs:426-431).
// - Pool events, observed on testnet (ledger 6404966, tx 4b751d6d): topics
//   ["repay", asset, from], data [amount, d_tokens_burnt]. SAC transfer:
//   topics ["transfer", from, to, "CODE:ISSUER"], data amount.
// - The guard publishes a `rescue` event for every rescue that lands
//   (contracts/guard/src/lib.rs RescueEvent): topics ["rescue", account,
//   keeper], data {amount, fee, hf_before, hf_after, auction_cancelled}.
// - getEvents scans at most 10,000 ledgers per request on the providers we use;
//   the cursor's high 32 bits are the ledger it stopped at (research/blend_liquidations.ts).
// - Testnet RPC keeps about 7 days of ledgers (getHealth oldestLedger).

import { Address, Asset, type Keypair, Operation, type rpc, scValToNative, type Transaction, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { mulCeil, mulFloor, SCALAR_12, SCALAR_7 } from "./auction.ts";
import { collateralBaseOf, hfOfBases, liabilityBaseOf, maxLiabilityAsset, minCollateralAsset } from "./blend-health.ts";
import { blendEmissionKeys, type Chain, contractExists, contractIdFor, type CustomSigner, fmt7, type InvokeOpts, type ReadWriteRule, REQ, request, S7, type Sent, sha256, sv, txLink, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { describeError, ErrorNamer } from "./errors.ts";
import { HF_NO_DEBT } from "./market.ts";
import { LOCK_TTL_LEDGERS, OracleLock } from "./oracle-lock.ts";
import { ensureFreshPrices, lastPrice, setPrice } from "./prices.ts";
import { rescuesNeed } from "./stress.ts";
import { NotWorthIt } from "./economics.ts";
import { type AccountConfig, Keeper, type Report } from "./rescuer.ts";

// ---------- accounts ----------

/** Salt for the user's n-th Parachute account. The deployer is the owner's G address. */
export const protectSalt = (index: number): Uint8Array => sha256(`parachute/protect/v1/${index}`);

/** The account an owner gets at `index`: createCustomContract(owner, salt) is deterministic, so any device finds it again. */
export const protectAccountId = (c: Chain, owner: string, index: number): string => contractIdFor(c, owner, protectSalt(index));

/** The owner's accounts at indexes 0, 1, ... up to the first one that does not exist. */
export async function findProtectAccounts(c: Chain, owner: string, max = 10): Promise<{ index: number; id: string }[]> {
  const out: { index: number; id: string }[] = [];
  for (let i = 0; i < max; i++) {
    const id = protectAccountId(c, owner, i);
    if (!(await contractExists(c, id))) break;
    out.push({ index: i, id });
  }
  return out;
}

// ---------- settings ----------

/**
 * What guard.register enforces on chain (contracts/guard/src/lib.rs, 7 decimals):
 * trigger in (1.0000100, 1.5] (TriggerOutOfRange 323), target in (trigger, 2.0]
 * (TargetOutOfRange 324), cap > 0 (CapNotPositive 325).
 */
export const GUARD_BOUNDS = { triggerFloor: 10_000_100n, triggerMax: 15_000_000n, targetMax: 20_000_000n } as const;
/** HF bounds offered on the page (7 decimals), inside GUARD_BOUNDS. */
export const LIMITS = { triggerMin: 10_200_000n, triggerMax: 12_000_000n, targetMax: 15_000_000n } as const;
export const DEFAULTS = { trigger: 10_500_000n, target: 11_500_000n, openHf: 12_500_000n } as const;

export type Settings = AccountConfig;

/** The settings form's starting values: the default trigger and target, and a cap of 30% of the debt in whole PUSD (100 PUSD with no debt). */
export function defaultSettings(debtPusd: bigint): Settings {
  return { trigger: DEFAULTS.trigger, target: DEFAULTS.target, cap: ((debtPusd * 3n) / 10n / S7) * S7 || 100n * S7 };
}

/** Rescues the suggested reserve covers if XLM keeps falling. */
export const RESERVE_RESCUES = 2;

/**
 * The reserve /protect suggests: what the first RESERVE_RESCUES rescues take
 * (repay plus fee) at the default settings, by the stress test (stress.ts
 * rescuesNeed), rounded up to a whole PUSD. 0 with no debt.
 */
export function suggestedReserve(l: Pick<Loan, "collateralXlm" | "debtPusd" | "market">): bigint {
  if (l.debtPusd === 0n) return 0n;
  const need = rescuesNeed({ collateralXlm: l.collateralXlm, debtPusd: l.debtPusd, ...defaultSettings(l.debtPusd) }, l.market, RESERVE_RESCUES);
  return ((need + S7 - 1n) / S7) * S7;
}

/** PUSD in the account beyond the suggested reserve, offered back to the wallet when it is over half as much again (a new loan's whole borrow); 0 otherwise. */
export function reserveExcess(l: Pick<Loan, "collateralXlm" | "debtPusd" | "market" | "reservePusd">): bigint {
  const keep = suggestedReserve(l);
  return keep > 0n && l.reservePusd > keep + keep / 2n ? l.reservePusd - keep : 0n;
}

/** Problems with a proposed setting, as plain sentences; empty when it is valid. */
export function settingsProblems(s: Settings): string[] {
  const out: string[] = [];
  if (s.trigger < LIMITS.triggerMin || s.trigger > LIMITS.triggerMax) out.push(`Trigger must be between ${fmtHf(LIMITS.triggerMin)} and ${fmtHf(LIMITS.triggerMax)}.`);
  if (s.target <= s.trigger) out.push("Target must be above the trigger.");
  if (s.target > LIMITS.targetMax) out.push(`Target can be at most ${fmtHf(LIMITS.targetMax)}.`);
  if (s.cap <= 0n) out.push("Cap must be more than 0 PUSD.");
  return out;
}

// ---------- formatting ----------

/** 7-decimal amount with thousands separators and at most `dp` decimals (rounded half up). */
export function fmtAmount(v: bigint, dp = 2): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const scale = 10n ** BigInt(7 - dp);
  const r = (a + scale / 2n) / scale;
  const p = 10n ** BigInt(dp);
  const frac = dp ? (r % p).toString().padStart(dp, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${(r / p).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
export const fmtHf = (v: bigint): string => (v >= HF_NO_DEBT / 2n ? "no debt" : (Number(v) / 1e7).toFixed(3));
export const short = (a: string): string => (a.length > 14 ? `${a.slice(0, 5)}...${a.slice(-4)}` : a);

/** Decimal text (e.g. "1.05", "250") to 7-decimal fixed point, or null when it does not parse. */
export function parseAmount(text: string): bigint | null {
  const m = /^\s*(\d{1,12})(?:\.(\d{0,7}))?\s*$/.exec(text.replace(/,/g, ""));
  if (!m) return null;
  return BigInt(m[1]!) * S7 + BigInt((m[2] ?? "").padEnd(7, "0") || "0");
}

// ---------- plans: one transaction each ----------

export type Plan = {
  id: string;
  title: string;
  /** what the action does, in plain words, shown before the readback of the transaction itself */
  summary: string[];
  build:
    | { kind: "soroban"; op: xdr.Operation; owners?: Record<string, string>; custom?: Record<string, CustomSigner>; cpuMarginPct?: number; readWrite?: ReadWriteRule[] }
    | { kind: "classic"; ops: xdr.Operation[] }
    /** an ExtendFootprintTTL over an OZ account's two Parachute rules (oz-protect.ts ozExtendRules) */
    | { kind: "oz-extend"; account: string; rules: { pool: number; debt: number } };
};

/**
 * Every Soroban plan declares the pool's emission entries (EmisData, UserEmis)
 * read-write, as rescues and moves do (chain.ts withReadWrite, rescuer.ts
 * assembleRescue): on a busy pool a submit simulated one ledger after another
 * user's only reads them and is then refused "outside of the footprint" (Blend
 * TestnetV2 tx acf09178). The rule moves only keys the simulation read, so a
 * plan that does not touch the pool pays nothing for it.
 */
const soroban = (st: Deployment, op: xdr.Operation, owners?: Record<string, string>, cpuMarginPct?: number): Plan["build"] => ({
  kind: "soroban",
  op,
  readWrite: blendEmissionKeys(st.contracts.pool!),
  ...(owners ? { owners } : {}),
  ...(cpuMarginPct ? { cpuMarginPct } : {}),
});
/**
 * Instruction margin for a plan that submits to the pool: simulated with no
 * time elapsed, Blend skips each touched reserve's emission update, about
 * 290,000 instructions apiece in the ledger where it runs (a TestnetV2 repay:
 * 2,592,936 simulated and refused in tx f98b223f, 2,863,273 with the update in
 * tx 0e1eef84), against about 3M for an open or repay. 25%, as for moves; at 3
 * stroops per 10,000 instructions (chain.ts FEE_PER_10K_INSTRUCTIONS) about 225 stroops.
 */
export const POOL_SUBMIT_CPU_MARGIN_PCT = 25;

/** The prepareOp options a Soroban plan asks for. */
export const planOpts = (b: { owners?: Record<string, string>; custom?: Record<string, CustomSigner>; cpuMarginPct?: number; readWrite?: ReadWriteRule[] }): InvokeOpts => ({
  owners: b.owners,
  custom: b.custom,
  cpuMarginPct: b.cpuMarginPct,
  readWrite: b.readWrite,
});

export function deployPlan(st: Deployment, owner: string, index: number): Plan {
  const delegate = st.contracts.rescue_delegate!;
  return {
    id: "deploy",
    title: "Deploy your Parachute account",
    summary: [
      "Creates a smart account that only your wallet controls. Your loan lives in it.",
      `It names the Parachute rescue delegate (${short(delegate)}), which can only repay your own debt from your own reserve, and only when the guard says the loan is falling.`,
      `Its address is fixed by your wallet address and slot ${index}, so it can be found again from any device.`,
    ],
    build: soroban(
      st,
      Operation.createCustomContract({
        address: new Address(owner),
        wasmHash: Buffer.from(st.wasm.account!, "hex"),
        salt: Buffer.from(protectSalt(index)),
        constructorArgs: [sv.addr(owner), sv.addr(delegate)],
      }),
    ),
  };
}

export function fundPlan(st: Deployment, owner: string, account: string, amount: bigint): Plan {
  return {
    id: "fund",
    title: `Send ${fmtAmount(amount)} XLM to your account`,
    summary: [`Moves ${fmtAmount(amount)} testnet XLM from your wallet into your Parachute account, to use as collateral.`],
    build: soroban(st, tokenCall(st.assets.xlm!.sac, "transfer", [sv.addr(owner), sv.addr(account), sv.i128(amount)])),
  };
}

export function openPlan(st: Deployment, owner: string, account: string, collateral: bigint, borrow: bigint, hfAtOpen: bigint): Plan {
  const reqs = [request(REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, collateral), request(REQ.BORROW, st.assets.pusd!.sac, borrow)];
  return {
    id: "open",
    title: "Supply collateral and borrow PUSD",
    summary: [
      `Supplies ${fmtAmount(collateral)} XLM to the Blend pool as collateral and borrows ${fmtAmount(borrow)} PUSD against it, in one transaction.`,
      `Health factor right after: about ${fmtHf(hfAtOpen)}. Blend liquidates below 1.00.`,
      "The PUSD you borrow stays in your Parachute account. That balance is your reserve: rescues are paid from it.",
    ],
    build: soroban(st, submitOp(st, account, reqs), { [account]: owner }, POOL_SUBMIT_CPU_MARGIN_PCT),
  };
}

export function registerPlan(st: Deployment, owner: string, account: string, s: Settings, change: boolean): Plan {
  return {
    id: change ? "settings" : "register",
    title: change ? "Change protection settings" : "Turn on protection",
    summary: [
      `Trigger ${fmtHf(s.trigger)}: once your health factor falls below this, any keeper may rescue the loan.`,
      `Target ${fmtHf(s.target)}: a rescue repays just enough debt to bring the health factor back up to here.`,
      `Cap ${fmtAmount(s.cap)} PUSD: the most one rescue may repay from your reserve.`,
      "Each rescue pays the keeper a fee from your reserve, capped by the guard: 0.25% of the amount repaid at the trigger, rising to 2% as the health factor nears 1.00 (contracts/guard/src/fee.rs).",
    ],
    build: soroban(st, contractCall(st.contracts.guard!, "register", [sv.addr(account), sv.i128(s.trigger), sv.i128(s.target), sv.i128(s.cap)]), { [account]: owner }),
  };
}

export function pausePlan(st: Deployment, owner: string, account: string, paused: boolean): Plan {
  return {
    id: paused ? "pause" : "resume",
    title: paused ? "Pause protection" : "Resume protection",
    summary: paused
      ? ["Stops every rescue: your account refuses the rescue delegate until you resume. Your settings stay as they are.", "Blend can still liquidate the loan while protection is paused."]
      : ["Lets keepers rescue the loan again when it falls below the trigger."],
    build: soroban(st, contractCall(account, "set_paused", [sv.bool(paused)]), { [account]: owner }),
  };
}

/** Sends debt asset from the wallet into the account: the reserve rescues are paid from (a moved loan arrives without one). */
export function reservePlan(st: Deployment, owner: string, account: string, amount: bigint): Plan {
  const code = st.assets.pusd!.code;
  return {
    id: "reserve",
    title: `Put ${fmtAmount(amount)} ${code} in your reserve`,
    summary: [
      `Sends ${fmtAmount(amount)} ${code} from your wallet to your Parachute account. Rescues repay your debt from this balance, and the keeper's fee comes out of it.`,
      "You can withdraw it back to your wallet at any time.",
    ],
    build: soroban(st, tokenCall(st.assets.pusd!.sac, "transfer", [sv.addr(owner), sv.addr(account), sv.i128(amount)])),
  };
}

export function withdrawPlan(st: Deployment, owner: string, account: string, amount: bigint): Plan {
  return {
    id: "withdraw",
    title: `Withdraw ${fmtAmount(amount)} PUSD from the reserve`,
    summary: [`Sends ${fmtAmount(amount)} PUSD from your account's reserve to your wallet. A smaller reserve means smaller rescues.`],
    build: soroban(st, tokenCall(st.assets.pusd!.sac, "transfer", [sv.addr(account), sv.addr(owner), sv.i128(amount)]), { [account]: owner }),
  };
}

export function repayPlan(st: Deployment, owner: string, account: string, amount: bigint): Plan {
  return {
    id: "repay",
    title: `Repay ${fmtAmount(amount)} PUSD`,
    summary: [`Repays ${fmtAmount(amount)} PUSD of your Blend debt from your account's reserve. Anything above the debt comes back to your account.`],
    build: soroban(st, submitOp(st, account, [request(REQ.REPAY, st.assets.pusd!.sac, amount)]), { [account]: owner }, POOL_SUBMIT_CPU_MARGIN_PCT),
  };
}

export function trustlinePlan(st: Deployment): Plan {
  const p = st.assets.pusd!;
  return {
    id: "trustline",
    title: "Add PUSD to your wallet",
    summary: ["Adds a PUSD trustline to your wallet so it can receive PUSD from your reserve. This locks 0.5 XLM of your wallet's balance as a reserve."],
    build: { kind: "classic", ops: [Operation.changeTrust({ asset: new Asset(p.code, p.issuer!) })] },
  };
}

function contractCall(contract: string, fn: string, args: xdr.ScVal[]): xdr.Operation {
  return Operation.invokeContractFunction({ contract, function: fn, args });
}
const tokenCall = contractCall;
function submitOp(st: Deployment, account: string, reqs: xdr.ScVal[]): xdr.Operation {
  return contractCall(st.contracts.pool!, "submit", [sv.addr(account), sv.addr(account), sv.addr(account), sv.vec(reqs)]);
}

// ---------- readback: what the prepared transaction itself says ----------

export type Names = Record<string, string>;

/** Labels for every address a Parachute transaction can name. */
export function namesFor(st: Deployment, extra: Names = {}): Names {
  return {
    [st.contracts.pool!]: "Blend pool",
    [st.contracts.guard!]: "Parachute guard",
    [st.contracts.rescue_delegate!]: "rescue delegate",
    [st.contracts.demo_oracle!]: "demo oracle",
    ...(st.contracts.migrator ? { [st.contracts.migrator]: "Parachute migrator" } : {}),
    [st.assets.xlm!.sac]: "XLM token",
    [st.assets.pusd!.sac]: "PUSD token",
    [st.assets.pusd!.issuer!]: "PUSD issuer",
    ...extra,
  };
}

export type Readback = {
  source: string;
  /** maximum network fee in XLM */
  fee: string;
  /** the transaction's operation, decoded */
  calls: string[];
  /** every authorization in it: who authorizes what */
  auths: string[];
};

const REQ_NAMES: Record<number, string> = { 0: "supply", 1: "withdraw", 2: "supply collateral", 3: "withdraw collateral", 4: "borrow", 5: "repay", 6: "fill liquidation", 9: "delete liquidation" };

/** Decodes a prepared (unsigned) transaction into readable lines. */
export function readback(tx: Transaction, st: Deployment, names: Names): Readback {
  const name = (a: string) => names[a] ?? short(a);
  const tokenOf = (sac: string) => (sac === st.assets.xlm!.sac ? "XLM" : sac === st.assets.pusd!.sac ? "PUSD" : name(sac));
  const calls: string[] = [];
  const auths: string[] = [];

  const callText = (contract: string, fn: string, args: unknown[]): string => {
    if (fn === "submit" && contract === st.contracts.pool && Array.isArray(args[3])) {
      const reqs = (args[3] as { request_type: number; address: string; amount: bigint }[]).map(
        (r) => `${REQ_NAMES[r.request_type] ?? `request ${r.request_type}`} ${fmtAmount(BigInt(r.amount), 7)} ${tokenOf(r.address)}`,
      );
      const [from, spender, to] = args as string[];
      const parties = from === spender && from === to ? `for ${name(from!)}` : `from ${name(from!)}, paid by ${name(spender!)}, to ${name(to!)}`;
      return `Blend pool.submit ${parties}: ${reqs.join("; ")}`;
    }
    if (fn === "transfer" && args.length === 3) {
      const [from, to, amount] = args as [string, string, bigint];
      return `${name(contract)}.transfer ${fmtAmount(BigInt(amount), 7)} ${tokenOf(contract)} from ${name(from)} to ${name(to)}`;
    }
    if (fn === "register" && contract === st.contracts.guard) {
      const [acct, trigger, target, cap] = args as [string, bigint, bigint, bigint];
      return `Parachute guard.register ${name(acct)}: trigger ${fmtHf(BigInt(trigger))}, target ${fmtHf(BigInt(target))}, cap ${fmtAmount(BigInt(cap))} PUSD`;
    }
    if (fn === "migrate" && contract === st.contracts.migrator) {
      const [wallet, acct, , , own, steps, last, minHf] = args as [string, string, unknown, string, bigint, { withdraw: bigint; borrow: bigint }[], bigint | null | undefined, bigint];
      const n = Array.isArray(steps) ? steps.length : 0;
      const borrowed = (Array.isArray(steps) ? steps : []).reduce((s, x) => s + BigInt(x.borrow), 0n);
      const what = last === null || last === undefined ? "all of it: the wallet ends with no debt and no collateral here" : `one chunk, last withdrawal ${fmtAmount(BigInt(last), 7)} XLM; both loans must end at HF ${fmtHf(BigInt(minHf) > 10_100_000n ? BigInt(minHf) : 10_100_000n)} or more (one that owes nothing passes)`;
      const ownText = BigInt(own) > 0n ? `, repaying ${fmtAmount(BigInt(own), 7)} PUSD from the wallet and borrowing it back to it` : "";
      return `Parachute migrator.migrate: moves ${name(wallet)}'s loan into ${name(acct)} in ${n} step${n === 1 ? "" : "s"} (the account borrows ${fmtAmount(borrowed, 7)} PUSD to repay the wallet${ownText}), ${what}`;
    }
    if (fn === "set_paused" && args.length === 2) return `${name(contract)}.set_paused(${name(String(args[0]))}, ${String(args[1])}): ${args[1] ? "pause" : "resume"} rescues of that account`;
    if (fn === "set_paused") return `${name(contract)}.set_paused(${String(args[0])}): ${args[0] ? "pause" : "resume"} rescues`;
    if (fn === "__check_auth") {
      // An OpenZeppelin smart account's Delegated signer authorizes the digest preimage (account, payload, rule ids).
      const pre = args[0] as { signature_payload?: Uint8Array; context_rule_ids?: number[] } | Uint8Array;
      if (!(pre instanceof Uint8Array) && pre && typeof pre === "object" && pre.signature_payload) {
        const ids = (pre.context_rule_ids ?? []).map(Number);
        return `${name(contract)}.__check_auth for payload ${Buffer.from(pre.signature_payload).toString("hex").slice(0, 16)}... under rule ${[...new Set(ids)].join(", ")}: approves the authorization above, and only it`;
      }
      const p = pre instanceof Uint8Array ? Buffer.from(pre).toString("hex") : String(pre);
      return `${name(contract)}.__check_auth for payload ${p.slice(0, 16)}...: approves the authorization above, and only it`;
    }
    if (fn === "add_context_rule") {
      const [type, rule, , signers, policies] = args as [[string, string?], string, unknown, unknown[], Record<string, unknown> | Map<string, unknown>];
      const pols = policies instanceof Map ? [...policies.keys()] : Object.keys(policies ?? {});
      const what = type[0] === "CallContract" ? `calls to ${name(String(type[1]))}` : "any call";
      return `${name(contract)}.add_context_rule "${rule}": ${what}, ${Array.isArray(signers) && signers.length ? `${signers.length} signer(s)` : "no signers"}, checked by ${pols.map((x) => name(x)).join(", ") || "no policy"}`;
    }
    if (fn === "remove_context_rule") return `${name(contract)}.remove_context_rule(rule ${String(args[0])})`;
    return `${name(contract)}.${fn}(${args.map((a) => (typeof a === "string" ? name(a) : typeof a === "bigint" ? a.toString() : JSON.stringify(a))).join(", ")})`;
  };

  const invokeText = (ica: xdr.InvokeContractArgs): string =>
    callText(Address.fromScAddress(ica.contractAddress).toString(), String(ica.functionName), ica.args.map((a) => scValToNative(a)));

  const createText = (cca: xdr.CreateContractArgsV2): string => {
    const pre = cca.contractIdPreimage as unknown as { type: string; value: { address: xdr.ScAddress } };
    const deployer = pre.type === "contractIdPreimageFromAddress" ? name(Address.fromScAddress(pre.value.address).toString()) : "?";
    // ContractExecutable XDR: a 4-byte arm then, for contractExecutableWasm, the 32-byte wasm hash.
    const exe = Buffer.from(cca.executable.toXDR());
    const wasm = exe.length === 36 ? exe.subarray(4, 8).toString("hex") : "?";
    const args = cca.constructorArgs.map((a) => scValToNative(a) as unknown);
    // An OpenZeppelin smart account's constructor takes (signers, policies) for its Default rule.
    if (Array.isArray(args[0])) {
      const signers = (args[0] as unknown[]).map((x) => (Array.isArray(x) && x[0] === "Delegated" ? `Delegated(${name(String(x[1]))})` : JSON.stringify(x)));
      const pols = args[1] instanceof Map ? args[1].size : Object.keys((args[1] as object) ?? {}).length;
      return `deploy an OpenZeppelin smart account (wasm ${wasm}...) from ${deployer}: Default rule signed by ${signers.join(", ") || "nobody"}, ${pols ? `${pols} policies` : "no policies"}`;
    }
    const owner = typeof args[0] === "string" ? name(args[0]) : "?";
    // The deployment's own delegate is named "rescue delegate" (namesFor): say it once.
    const named = typeof args[1] === "string" ? name(args[1]) : null;
    const delegate = named === null ? "no rescue delegate" : named === "rescue delegate" ? "the Parachute rescue delegate" : `rescue delegate ${named}`;
    return `deploy a Parachute account (wasm ${wasm}...) from ${deployer}: owner ${owner}, with ${delegate}`;
  };

  const tree = (inv: xdr.SorobanAuthorizedInvocation, depth: number, out: string[]) => {
    const f = inv.function as unknown as { type: string; value: unknown };
    const text =
      f.type === "sorobanAuthorizedFunctionTypeContractFn"
        ? invokeText(f.value as xdr.InvokeContractArgs)
        : f.type === "sorobanAuthorizedFunctionTypeCreateContractV2HostFn"
          ? createText(f.value as xdr.CreateContractArgsV2)
          : f.type;
    out.push(`${"  ".repeat(depth)}${depth ? "then " : ""}${text}`);
    for (const s of inv.subInvocations) tree(s, depth + 1, out);
  };

  for (const op of tx.operations) {
    if (op.type === "invokeHostFunction") {
      const func = op.func as unknown as { type: string; value: unknown };
      if (func.type === "hostFunctionTypeInvokeContract") calls.push(invokeText(func.value as xdr.InvokeContractArgs));
      else if (func.type === "hostFunctionTypeCreateContractV2") calls.push(createText(func.value as xdr.CreateContractArgsV2));
      else calls.push(func.type);
      for (const e of op.auth ?? []) {
        const cr = e.credentials as unknown as { type: string; value: { address?: xdr.ScAddress; addressCredentials?: { address: xdr.ScAddress } } };
        const lines: string[] = [];
        tree(e.rootInvocation, 1, lines);
        const who =
          cr.type === "sorobanCredentialsSourceAccount"
            ? `${name(tx.source)} (covered by this transaction's signature)`
            : name(Address.fromScAddress(cr.value.address ?? cr.value.addressCredentials!.address).toString());
        auths.push(`${who} authorizes:`, ...lines);
      }
    } else if (op.type === "extendFootprintTtl") {
      // ExtendFootprintTTLOp extends every read-only footprint entry to ledgerSeq + extendTo (ttl.ts header).
      const extendTo = (op as unknown as { extendTo: number }).extendTo;
      const env = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: { resources: { footprint: { readOnly: xdr.LedgerKey[] } } } } } } };
      const what = (env.v1.tx.ext.sorobanData?.resources.footprint.readOnly ?? []).map((k) => {
        if (k.type !== "contractData") return String(k.type);
        const owner = name(Address.fromScAddress(k.contractData.contract).toString());
        if (k.contractData.key.type === "scvLedgerKeyContractInstance") return `${owner} instance`;
        const v = scValToNative(k.contractData.key) as unknown;
        return Array.isArray(v) && typeof v[0] === "string" ? `${owner} ${v[0]}(${v.slice(1).map(String).join(", ")})` : `${owner} entry`;
      });
      calls.push(`extend the rent of ${what.join(", ")} to ${extendTo.toLocaleString("en-US")} ledgers past the ledger it lands in (about ${Math.round(extendTo / 17_280)} days); no contract runs and nothing else changes`);
    } else if (op.type === "changeTrust") {
      const line = (op as unknown as { line: Asset }).line;
      calls.push(`add a ${line.getCode()} trustline (issuer ${name(line.getIssuer() ?? "?")}) to ${name(tx.source)}`);
    } else {
      calls.push(op.type);
    }
  }
  return { source: tx.source, fee: fmtAmount(BigInt(tx.fee), 7), calls, auths };
}

// ---------- the loan, read live ----------

type Reserve = { config: { index: number; c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint } };
type PriceData = { price: bigint; timestamp: bigint };
const stellarAsset = (a: string) => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(a)]);

export type LoanMarket = { cXlm: bigint; lPusd: bigint; bRateXlm: bigint; dRatePusd: bigint; xlmPrice: bigint; pusdPrice: bigint; priceTime: bigint };

export async function readMarketView(c: Chain, st: Deployment): Promise<LoanMarket> {
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const oracle = st.contracts.demo_oracle!;
  const [rx, rp, px, pp] = await Promise.all([
    view<Reserve>(c, pool, "get_reserve", [sv.addr(xlm)]),
    view<Reserve>(c, pool, "get_reserve", [sv.addr(pusd)]),
    view<PriceData>(c, oracle, "lastprice", [stellarAsset(xlm)]),
    view<PriceData>(c, oracle, "lastprice", [stellarAsset(pusd)]),
  ]);
  return {
    cXlm: BigInt(rx.config.c_factor),
    lPusd: BigInt(rp.config.l_factor),
    bRateXlm: BigInt(rx.data.b_rate),
    dRatePusd: BigInt(rp.data.d_rate),
    xlmPrice: BigInt(px.price),
    pusdPrice: BigInt(pp.price),
    priceTime: BigInt(px.timestamp < pp.timestamp ? px.timestamp : pp.timestamp),
  };
}

// Both reserves and the oracle use 7 decimals on the demo pool and on TestnetV2
// (reserve scalar and oracle scalar 1e7), so the scalars below are SCALAR_7.

/**
 * Blend's HF for XLM collateral and PUSD debt (underlying, 7 decimals), with
 * blend-health.ts's steps in Blend's order (health_factor.rs:27-84): c_factor
 * and l_factor before the price.
 */
export function hfFrom(collateralXlm: bigint, debtPusd: bigint, m: LoanMarket): bigint {
  if (debtPusd <= 0n) return HF_NO_DEBT;
  const collBase = collateralBaseOf(m.xlmPrice, collateralXlm, m.cXlm, SCALAR_7);
  const liabBase = liabilityBaseOf(m.pusdPrice, debtPusd, m.lPusd, SCALAR_7);
  return hfOfBases(collBase, liabBase, SCALAR_7)!;
}

/** The most PUSD debt `collateralXlm` can carry with hfFrom at least `hf` (the exact inverse of hfFrom's rounding). */
export function maxDebtAt(collateralXlm: bigint, hf: bigint, m: LoanMarket): bigint {
  const collBase = collateralBaseOf(m.xlmPrice, collateralXlm, m.cXlm, SCALAR_7);
  return maxLiabilityAsset(mulFloor(collBase, SCALAR_7, hf), m.pusdPrice, m.lPusd, SCALAR_7);
}

/** The least XLM collateral that carries `debtPusd` with hfFrom at least `hf` (the exact inverse of hfFrom's rounding). */
export function minCollateralAt(debtPusd: bigint, hf: bigint, m: LoanMarket): bigint {
  const liabBase = liabilityBaseOf(m.pusdPrice, debtPusd, m.lPusd, SCALAR_7);
  return minCollateralAsset(mulCeil(liabBase, hf, SCALAR_7), m.xlmPrice, m.cXlm, SCALAR_7);
}

/** The borrow that gives `hf` for `collateralXlm` at today's price (rounded down to whole PUSD). */
export function borrowFor(collateralXlm: bigint, hf: bigint, m: LoanMarket): bigint {
  return (maxDebtAt(collateralXlm, hf, m) / S7) * S7;
}

export type Loan = {
  account: string;
  owner: string;
  delegate: string | null;
  paused: boolean;
  config: AccountConfig | null;
  hf: bigint;
  collateralXlm: bigint;
  debtPusd: bigint;
  /** PUSD in the account: what rescues and repays are paid from */
  reservePusd: bigint;
  /** XLM in the account itself, not yet supplied */
  accountXlm: bigint;
  ownerXlm: bigint;
  /** null when the wallet has no PUSD trustline */
  ownerPusd: bigint | null;
  auctionOpen: boolean;
  market: LoanMarket;
};

async function balanceOr<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

/**
 * Who controls an account that is not a Parachute account (an OpenZeppelin
 * smart account has no owner(), rescue_delegate() or paused()): the caller
 * reads these its own way (oz-protect.ts readOzLoan).
 */
export type LoanControl = { owner: string; delegate: string | null; paused: boolean };

export async function readLoan(c: Chain, st: Deployment, account: string, control?: LoanControl): Promise<Loan> {
  const pool = st.contracts.pool!;
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const owner = control ? control.owner : await view<unknown>(c, account, "owner");
  if (typeof owner !== "string") throw new Error(`${account} is an older Parachute account (its owner is a raw ed25519 key, not an address): open a new one`);
  const [market, pos, delegate, paused, config, reservePusd, accountXlm, ownerXlm, ownerPusd, auction] = await Promise.all([
    readMarketView(c, st),
    view<{ collateral: Record<string, bigint>; liabilities: Record<string, bigint> }>(c, pool, "get_positions", [sv.addr(account)]),
    control ? Promise.resolve(control.delegate) : view<string | null>(c, account, "rescue_delegate"),
    control ? Promise.resolve(control.paused) : balanceOr(view<boolean>(c, account, "paused"), false),
    view<AccountConfig | null>(c, st.contracts.guard!, "account_config", [sv.addr(account)]),
    view<bigint>(c, pusd, "balance", [sv.addr(account)]),
    view<bigint>(c, xlm, "balance", [sv.addr(account)]),
    balanceOr(view<bigint>(c, xlm, "balance", [sv.addr(owner)]), 0n),
    balanceOr(view<bigint>(c, pusd, "balance", [sv.addr(owner)]).then((v) => v as bigint | null), null),
    balanceOr(view<unknown>(c, pool, "get_auction", [sv.u32(0), sv.addr(account)]).then(() => true), false),
  ]);
  const collateralXlm = mulFloor(BigInt(pos.collateral["0"] ?? 0n), market.bRateXlm, SCALAR_12);
  const debtPusd = mulCeil(BigInt(pos.liabilities["1"] ?? 0n), market.dRatePusd, SCALAR_12);
  return {
    account,
    owner,
    delegate: delegate ?? null,
    paused,
    config: config ?? null,
    hf: hfFrom(collateralXlm, debtPusd, market),
    collateralXlm,
    debtPusd,
    reservePusd: BigInt(reservePusd),
    accountXlm: BigInt(accountXlm),
    ownerXlm: BigInt(ownerXlm),
    ownerPusd: ownerPusd === null ? null : BigInt(ownerPusd),
    auctionOpen: auction,
    market,
  };
}

// ---------- rescue history ----------

export type RescueLine = {
  hash: string;
  ledger: number;
  closedAt: string;
  /** the rescued account (the event's second topic) */
  account: string;
  keeper: string;
  /**
   * The amount the keeper sent (RescueEvent.amount): what it asked the guard
   * to repay. Blend repays at most the debt, so the debt can fall by less;
   * only the rescue's own return value (RescueReport.repaid, debt before
   * minus debt after) says what was repaid. Shown as "amount sent" when
   * `repaid` is unknown.
   */
  sent: bigint;
  /**
   * RescueReport.repaid, read from the rescue transaction's return value when
   * the transaction called guard.rescue directly (every keeper built on
   * packages/core does) and its report matches this event. Undefined for a
   * rescue made through another contract, or past the RPC's retention.
   */
  repaid?: bigint;
  fee: bigint;
  hfBefore: bigint;
  hfAfter: bigint;
  /** the rescue also deleted a live liquidation auction (Blend request 9) */
  auctionCancelled: boolean;
};

/** Ledger in a getEvents cursor (its high 32 bits). */
const cursorLedger = (cursor: string): number => Number(BigInt(cursor.split("-")[0]!) >> 32n);

/** Data of the guard's `rescue` event (contracts/guard/src/lib.rs RescueEvent; topics: "rescue", account, keeper). */
type RescueEventData = { amount: bigint; fee: bigint; hf_before: bigint; hf_after: bigint; auction_cancelled: boolean };

/**
 * Rescues of `account` from `startLedger` (clamped to what the RPC keeps) to
 * the latest ledger, read from the guard's `rescue` events, which the guard
 * publishes only after a rescue's post-condition holds. Topic filter
 * ["rescue", account, "*"] ("*" matches one segment: Stellar RPC getEvents,
 * https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents).
 * Returns the lines, newest first, and the ledger to resume from.
 */
export async function rescueHistory(c: Chain, st: Deployment, account: string, startLedger: number): Promise<{ lines: RescueLine[]; nextLedger: number }> {
  const r = await rescueEvents(c, st, { account }, startLedger);
  for (const l of r.lines) l.repaid = await rescueRepaid(c, l);
  return r;
}

/**
 * What Blend repaid in one rescue: the guard returns it (RescueReport.repaid,
 * debt before minus debt after) but does not put it in the event. Read from
 * the transaction's return value (Stellar RPC getTransaction, returnValue);
 * trusted only when that value is a RescueReport whose hf_before, hf_after and
 * fee match the event, so a transaction that wrapped the call in another
 * contract falls back to the amount sent.
 */
export async function rescueRepaid(c: Chain, l: Pick<RescueLine, "hash" | "fee" | "hfBefore" | "hfAfter">): Promise<bigint | undefined> {
  try {
    const t = await c.server.getTransaction(l.hash);
    if (t.status !== "SUCCESS" || !t.returnValue) return undefined;
    const v = scValToNative(t.returnValue) as Partial<Record<"repaid" | "fee" | "hf_before" | "hf_after", bigint>> | null;
    if (!v || typeof v !== "object" || v.repaid === undefined) return undefined;
    if (BigInt(v.hf_before ?? -1n) !== l.hfBefore || BigInt(v.hf_after ?? -1n) !== l.hfAfter || BigInt(v.fee ?? -1n) !== l.fee) return undefined;
    return BigInt(v.repaid);
  } catch {
    return undefined;
  }
}

/**
 * Rescues landed by `keeper` (any account), from the same events with the
 * topic filter ["rescue", "*", keeper]. The status badge counts them.
 */
export async function rescuesByKeeper(c: Chain, st: Deployment, keeper: string, startLedger: number): Promise<{ lines: RescueLine[]; nextLedger: number }> {
  return rescueEvents(c, st, { keeper }, startLedger);
}

/** Every rescue by any keeper, from the same events with the topic filter ["rescue", "*", "*"]. The status badge buckets them by keeper. */
export async function allRescues(c: Chain, st: Deployment, startLedger: number): Promise<{ lines: RescueLine[]; nextLedger: number }> {
  return rescueEvents(c, st, {}, startLedger);
}

async function rescueEvents(c: Chain, st: Deployment, by: { account?: string; keeper?: string }, startLedger: number): Promise<{ lines: RescueLine[]; nextLedger: number }> {
  const health = await c.server.getHealth();
  const from = Math.max(startLedger, health.oldestLedger);
  const end = health.latestLedger;
  if (from > end) return { lines: [], nextLedger: from };
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [st.contracts.guard!],
      topics: [[xdr.ScVal.scvSymbol("rescue").toXDR("base64"), by.account ? sv.addr(by.account).toXDR("base64") : "*", by.keeper ? sv.addr(by.keeper).toXDR("base64") : "*"]],
    },
  ];
  const seen = new Map<string, RescueLine>();
  let req: rpc.Server.GetEventsRequest = { startLedger: from, endLedger: end + 1, filters, limit: 200 };
  for (let page = 0; page < 40; page++) {
    const r = await c.server.getEvents(req);
    for (const e of r.events) {
      if (e.inSuccessfulContractCall === false) continue;
      const d = scValToNative(e.value) as RescueEventData;
      seen.set(e.id, {
        hash: e.txHash,
        ledger: e.ledger,
        closedAt: e.ledgerClosedAt,
        account: String(scValToNative(e.topic[1]!)),
        keeper: String(scValToNative(e.topic[2]!)),
        sent: BigInt(d.amount),
        fee: BigInt(d.fee),
        hfBefore: BigInt(d.hf_before),
        hfAfter: BigInt(d.hf_after),
        auctionCancelled: Boolean(d.auction_cancelled),
      });
    }
    if (!r.cursor || cursorLedger(r.cursor) >= end) break;
    req = { filters, limit: 200, cursor: r.cursor };
  }
  const lines = [...seen.values()].sort((a, b) => b.ledger - a.ledger);
  return { lines, nextLedger: end + 1 };
}

// ---------- testnet crash drill ----------

export type DrillStep = { text: string; hash?: string; kind?: "info" | "warn" | "error" };

/**
 * Testnet only. With a throwaway helper key (no wallet signature): take the
 * shared oracle's lock, move XLM down until this loan is below its trigger
 * (halfway between 1.00 and the trigger, so Blend cannot liquidate it), let
 * the helper rescue it as the keeper, then put the price back and release
 * the lock. HF is linear in the XLM price for XLM collateral and PUSD debt,
 * so the drill price is price * hfDrill / hf.
 */
/**
 * How the drill reads the loan and sends the rescue: by default a Parachute
 * account's (readLoan, Keeper.rescue with the rescue delegate attached); an
 * OpenZeppelin smart account passes its own (oz-protect.ts).
 */
export type DrillHooks = {
  readLoan?: (account: string) => Promise<Loan>;
  rescue?: (keeper: Keeper, account: string, loan: Loan) => Promise<{ hash: string; report: Report }>;
};

export async function crashDrill(c: Chain, st: Deployment, helper: Keypair, account: string, onStep: (s: DrillStep) => void, hooks: DrillHooks = {}): Promise<{ rescue: string | null }> {
  const loanOf = hooks.readLoan ?? ((a: string) => readLoan(c, st, a));
  const namer = new ErrorNamer(st);
  namer.addAccount(account, "your account");
  const xlm = st.assets.xlm!.sac;
  const keeper = new Keeper(c, st, helper);
  keeper.namer.addAccount(account, "your account");
  const trust = await keeper.ensureTrustline();
  if (trust) onStep({ text: "The helper key opened a PUSD trustline to receive the keeper fee.", hash: trust.hash });

  const lock = new OracleLock(c, st, helper, {
    ttl: LOCK_TTL_LEDGERS,
    onWait: (w) => onStep({ text: `Another visitor holds the shared oracle, about ${w.secondsLeft}s left. Waiting.`, kind: "warn" }),
  });
  const got = await lock.acquire();
  onStep({ text: `Took the shared oracle's lock for ${LOCK_TTL_LEDGERS} ledgers.`, hash: got.sent.hash });
  let rescue: string | null = null;
  let p0: bigint | null = null;
  try {
    for (const r of await ensureFreshPrices(c, st, helper)) onStep({ text: "Re-stamped a stale oracle price.", hash: r.hash });
    p0 = (await lastPrice(c, st, helper.publicKey(), xlm))?.price ?? null;
    if (p0 === null) throw new Error("the demo oracle has no XLM price");
    const loan = await loanOf(account);
    if (!loan.config) throw new Error("this account is not registered with the guard yet");
    if (loan.debtPusd === 0n) throw new Error("this account has no debt to rescue");
    const hfDrill = (S7 + loan.config.trigger) / 2n;
    let price = p0;
    if (loan.hf >= loan.config.trigger) {
      price = (p0 * hfDrill) / loan.hf;
      const r = await setPrice(c, st, helper, xlm, price);
      onStep({ text: `Moved XLM from $${fmt7(p0)} to $${fmt7(price)}, so your health factor drops to about ${fmtHf(hfDrill)}, below your ${fmtHf(loan.config.trigger)} trigger.`, hash: r.hash });
    }
    const after = await loanOf(account);
    onStep({ text: `Health factor now ${fmtHf(after.hf)} (trigger ${fmtHf(after.config!.trigger)}).` });
    try {
      const res = hooks.rescue ? await hooks.rescue(keeper, account, after) : await keeper.rescue("your loan", account, after.delegate ?? st.contracts.rescue_delegate!);
      rescue = res.hash;
      onStep({
        text: `The helper key, acting as a keeper, rescued your loan: repaid ${fmtAmount(res.report.repaid)} PUSD from your reserve, HF ${fmtHf(res.report.hf_before)} to ${fmtHf(res.report.hf_after)}, keeper paid ${fmtAmount(res.report.fee, 4)} PUSD.`,
        hash: res.hash,
      });
    } catch (e) {
      if (e instanceof NotWorthIt) onStep({ text: `The keeper ${e.message}: the PUSD fee does not cover the network fee, so no keeper will send this rescue.`, kind: "warn" });
      else onStep({ text: `The rescue was refused: ${describeError(e, namer)}`, kind: after.paused ? "info" : "error" });
    }
  } finally {
    if (p0 !== null) {
      try {
        const r = await setPrice(c, st, helper, xlm, p0);
        onStep({ text: `Put XLM back to $${fmt7(p0)}.`, hash: r.hash });
      } catch (e) {
        onStep({ text: `Could not restore the XLM price: ${describeError(e, namer)}`, kind: "warn" });
      }
    }
    try {
      onStep({ text: "Released the oracle lock.", hash: (await lock.release()).hash });
    } catch (e) {
      onStep({ text: `Could not release the oracle lock (it expires by itself): ${describeError(e, namer)}`, kind: "warn" });
    }
  }
  return { rescue };
}

export const explorerTx = (c: Chain, s: Sent | { hash: string }): string => txLink(c, s.hash);
