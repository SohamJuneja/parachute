// "I use an OpenZeppelin smart account": the logic behind /protect's OZ path. Browser-safe.
//
// An OpenZeppelin smart account (OpenZeppelin Contracts for Stellar v0.8.0, the
// multisig example account, unchanged) owned by a regular wallet key: its
// Default context rule has one signer, Signer::Delegated(<wallet G address>).
// Parachute protects it without a change to the guard, the rescue delegate or
// the Parachute account: the account gets two more context rules,
// CallContract(pool) and CallContract(debt asset), each with no signers and
// Parachute's policy as its only policy. The policy approves exactly what
// rescue_delegate approves for the guard's arm: a repay of the account's own
// debt from its own reserve, the pool's pull of that repay, and the keeper's
// fee, each once, in the ledger the guard armed (spike/oz on branch
// spike/oz-account, testnet rescue tx b477063d).
//
// Every owner action is one transaction whose source is the wallet: the OZ
// account's entry carries AuthPayload { Delegated(wallet) } with the Default
// rule's id for each context, and the wallet's entry for
// <account>.__check_auth(preimage) uses source-account credentials, so the
// wallet signs once (signTransaction), as for a Parachute account.
//
// Adding the two rules takes two transactions (two add_context_rule calls; a
// transaction holds one host function), each signed once. The second is
// prepared after the first lands: each writes rule data keyed by the next rule
// id, which the first one moves.
//
// Moving a wallet's loan in: the Parachute migrator reads the account's
// owner(), which an OZ account does not have, so the move here is two plain
// pool transactions. (1) The account supplies the wallet's collateral amount
// of XLM, paid by the wallet (Blend's spender), and borrows the wallet's debt
// to the wallet: one submit, signed once. (2) The wallet repays its own loan
// with that PUSD and withdraws all its collateral. Each one alone leaves every
// loan at least as healthy as the wallet's was, so stopping between them costs
// nothing; it needs free XLM in the wallet equal to the collateral.

import { Account, Address, BASE_FEE, type Keypair, Operation, rpc, scValToNative, SorobanDataBuilder, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { blendEmissionKeys, type Chain, contractExists, contractIdFor, type CustomSigner, prepareClassic, prepareOp, read, REQ, request, S7, sendAndPoll, sha256, SimFailed, sv, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { ErrorNamer } from "./errors.ts";
import { HF_NO_DEBT } from "./market.ts";
import { mulCeil, mulFloor, SCALAR_12 } from "./auction.ts";
import { OZ_RELEASE, OZ_RULE_NAMES, ozCallContract, ozContexts, ozDelegated, ozOwnerEntries, ozPaused, ozRescueAuth, ozRules } from "./oz.ts";
import { fmtAmount, fmtHf, hfFrom, type Loan, type Plan, planOpts, POOL_SUBMIT_CPU_MARGIN_PCT, readLoan, readMarketView, short } from "./protect.ts";
import { assembleRescue, type Quote, type Report } from "./rescuer.ts";
import { LEDGERS_PER_DAY, ozAccountKey, ozRuleEntry, prepareFootprintTx, stateArchival, WATCHED_EXTEND_WITHIN_LEDGERS } from "./ttl.ts";

// ---------- where the policy is ----------

/** Parachute's policy for OpenZeppelin smart accounts on the demo pool, and the OZ account wasm (deployments/testnet.json, npm run deploy:oz-policy). */
export type OzPolicy = {
  policy: string;
  guard: string;
  rescue_delegate: string;
  accountWasm: string;
  /** e.g. "v0.8.0" */
  release: string;
};

/** The demo pool's OZ policy (contracts.oz_policy, on the live guard pair) and wasm.oz_account; null before deploy:oz-policy. */
export function ozPolicy(st: Deployment): OzPolicy | null {
  const policy = st.contracts.oz_policy;
  const wasm = st.wasm.oz_account;
  if (!policy || !wasm) return null;
  const release = /v\d+\.\d+\.\d+/.exec(OZ_RELEASE)?.[0] ?? OZ_RELEASE;
  return { policy, guard: st.contracts.guard!, rescue_delegate: st.contracts.rescue_delegate!, accountWasm: wasm, release };
}

/** The deployment with the OZ policy's guard pair in place (the live pair today, so the same one). */
export const ozStack = (st: Deployment, oz: OzPolicy): Deployment => ({ ...st, contracts: { ...st.contracts, guard: oz.guard, rescue_delegate: oz.rescue_delegate } });

/** An ErrorNamer for the OZ path: the deployment's (it names the policy's errors) plus, once known, the account's. */
export function ozNamer(st: Deployment, oz: OzPolicy, account?: string): ErrorNamer {
  const n = new ErrorNamer(ozStack(st, oz));
  if (account) n.addOzAccount(account, "your smart account");
  return n;
}

// ---------- accounts ----------

export type OzRule = { id: number; name?: string; context_type: [string, string?]; policies: string[]; signers: unknown[] };

/**
 * Every context rule of an OZ account. Rule ids are never reused and removed
 * rules leave gaps (storage.rs NextId, Count), so read ids up from 0 until
 * Count rules are found; ContextRuleNotFound (3000) marks a gap.
 */
export async function ozAccountRules(c: Chain, source: string, account: string): Promise<OzRule[]> {
  const count = Number(await read<number>(c, source, account, "get_context_rules_count"));
  const out: OzRule[] = [];
  for (let id = 0; out.length < count && id < count + 32; id++) {
    try {
      const r = await read<OzRule>(c, source, account, "get_context_rule", [sv.u32(id)]);
      out.push({ ...r, id: Number(r.id) });
    } catch (e) {
      if (!/#3000\b|Contract, 3000\)/.test(String(e))) throw e;
    }
  }
  return out;
}


/** Salt for the n-th OZ account /protect deploys for a wallet (the wallet is the deployer). */
export const ozSalt = (index: number): Uint8Array => sha256(`parachute/oz/v1/${index}`);
export const ozAccountId = (c: Chain, owner: string, index: number): string => contractIdFor(c, owner, ozSalt(index));

/** The OZ accounts this page deployed for `owner`, at slots 0, 1, ... up to the first that does not exist. */
export async function findOzAccounts(c: Chain, owner: string, max = 10): Promise<{ index: number; id: string }[]> {
  const out: { index: number; id: string }[] = [];
  for (let i = 0; i < max; i++) {
    const id = ozAccountId(c, owner, i);
    if (!(await contractExists(c, id))) break;
    out.push({ index: i, id });
  }
  return out;
}

/** What the page knows about an OZ account's rules. */
export type OzStatus = {
  /** the rule the wallet signs with alone: a Default rule whose only signer is Delegated(wallet) and that has no policies */
  ownerRule: number | null;
  /** the two Parachute rules, once both are there */
  rules: { pool: number; debt: number } | undefined;
  /** each Parachute rule on its own (the first lands before the second is prepared) */
  poolRule: number | null;
  debtRule: number | null;
  /** the owner paused rescues in the policy */
  policyPaused: boolean;
  /**
   * Parachute rules left from a policy that was replaced: named like ours,
   * CallContract(pool or debt asset), no signers, a policy that is not the
   * current one. Removed before the new rules are added.
   */
  staleRules: { id: number; policies: string[] }[];
  /** with both rules in: the latest ledger and the earliest liveUntilLedgerSeq of the rules and their PolicyData (ozRulesShort) */
  rulesLive: { latestLedger: number; liveUntil: number } | null;
};

/**
 * `owner`: the wallet's G address (its signer is Delegated(owner)), or the
 * owner's Signer ScVal itself: a passkey's External(WebAuthn verifier, key data)
 * (oz-passkey.ts ozExternal).
 */
export async function readOzStatus(c: Chain, st: Deployment, oz: OzPolicy, source: string, account: string, owner: string | xdr.ScVal): Promise<OzStatus> {
  const [all, policyPaused] = await Promise.all([ozAccountRules(c, source, account), ozPaused(c, source, oz.policy, account)]);
  const mine = (typeof owner === "string" ? ozDelegated(owner) : owner).toXDR("base64");
  const ownerRule = all.find((r) => r.context_type[0] === "Default" && r.policies.length === 0 && r.signers.length === 1 && signerXdr(r.signers[0]) === mine)?.id ?? null;
  // A Parachute rule: CallContract(target), no signers, this policy (what its install accepts, one per target).
  const ruleFor = (target: string): number | null =>
    all.find((r) => r.context_type[0] === "CallContract" && r.context_type[1] === target && r.signers.length === 0 && r.policies.includes(oz.policy))?.id ?? null;
  const poolRule = ruleFor(st.contracts.pool!);
  const debtRule = ruleFor(st.assets.pusd!.sac);
  const names: string[] = Object.values(OZ_RULE_NAMES);
  const targets = [st.contracts.pool!, st.assets.pusd!.sac];
  const staleRules = all
    .filter((r) => names.includes(r.name ?? "") && r.context_type[0] === "CallContract" && targets.includes(r.context_type[1] ?? "") && r.signers.length === 0 && r.policies.length > 0 && !r.policies.includes(oz.policy))
    .map((r) => ({ id: r.id, policies: r.policies }));
  const rules = poolRule !== null && debtRule !== null ? { pool: poolRule, debt: debtRule } : undefined;
  const rulesLive = rules ? await ozRuleTtlEntries(c, account, rules).then(({ latestLedger, liveUntil }) => ({ latestLedger, liveUntil })) : null;
  return { ownerRule, rules, poolRule, debtRule, policyPaused, staleRules, rulesLive };
}

/** A rule's signer as read back (["Delegated", "G..."] or ["External", "C...", key data]) to the XDR of the same ScVal. */
function signerXdr(s: unknown): string | null {
  if (!Array.isArray(s) || typeof s[1] !== "string") return null;
  if (s[0] === "Delegated") return ozDelegated(s[1]).toXDR("base64");
  if (s[0] === "External" && s[2] instanceof Uint8Array) return ozExternal(s[1], s[2]).toXDR("base64");
  return null;
}

/** Signer::External(verifier, key data): a signer a verifier contract checks, such as a passkey (WebAuthn verifier, P-256 public key ++ credential id). */
export const ozExternal = (verifier: string, keyData: Uint8Array): xdr.ScVal => sv.vec([xdr.ScVal.scvSymbol("External"), sv.addr(verifier), xdr.ScVal.scvBytes(Buffer.from(keyData))]);

/** Why the wallet cannot drive this account from the page, or null when it can. */
export function ozAccountProblem(status: OzStatus, owner: string, signer = `Delegated(${short(owner)})`): string | null {
  if (status.ownerRule !== null) return null;
  return `this account has no rule that lets ${owner.length > 14 ? short(owner) : owner} sign alone (a Default rule whose only signer is ${signer}, with no policies), so this page cannot sign for it`;
}

/**
 * The loan in an OZ account: readLoan with the control read from the policy and
 * the account's rules. The delegate is the guard pair's while both Parachute
 * rules are there; paused is the policy's paused(account).
 */
export async function readOzLoan(c: Chain, st: Deployment, oz: OzPolicy, account: string, owner: string, signer?: xdr.ScVal): Promise<{ loan: Loan; status: OzStatus }> {
  const status = await readOzStatus(c, st, oz, owner, account, signer ?? owner);
  const loan = await readLoan(c, ozStack(st, oz), account, { owner, delegate: status.rules ? oz.rescue_delegate : null, paused: status.policyPaused });
  return { loan, status };
}

// ---------- signing: the owner path ----------

/** The prepareOp signer for an OZ account the wallet (the transaction's source) owns through `ownerRule`. */
export function ozOwnerSigner(account: string, owner: string, ownerRule: number, passphrase: string): Record<string, CustomSigner> {
  return {
    [account]: (entry, validUntil) => ozOwnerEntries(entry, { account, owner, ruleIds: ozContexts(entry.rootInvocation).map(() => ownerRule), validUntil, passphrase }),
  };
}

/**
 * A Parachute-account plan made to work for an OZ account: its owner path
 * (owners: { account: wallet }) becomes the OZ owner path. Plans that need no
 * account authorization (a transfer into the account) pass through.
 */
export function ozSigned(plan: Plan, account: string, owner: string, ownerRule: number, passphrase: string): Plan {
  if (plan.build.kind !== "soroban" || !plan.build.owners?.[account]) return plan;
  const { owners, ...rest } = plan.build;
  const others = Object.fromEntries(Object.entries(owners).filter(([k]) => k !== account));
  return {
    ...plan,
    build: { ...rest, ...(Object.keys(others).length ? { owners: others } : {}), custom: { ...(rest.custom ?? {}), ...ozOwnerSigner(account, owner, ownerRule, passphrase) } },
  };
}

// ---------- plans ----------

const call = (contract: string, fn: string, args: xdr.ScVal[]) => Operation.invokeContractFunction({ contract, function: fn, args });

export function ozDeployPlan(oz: OzPolicy, owner: string, index: number): Plan {
  return {
    id: "oz-deploy",
    title: "Deploy your OpenZeppelin smart account",
    summary: [
      `Deploys OpenZeppelin's smart account (OpenZeppelin Contracts for Stellar ${oz.release}, the multisig example account, unchanged) with one rule: your wallet signs alone.`,
      "Nothing Parachute can use is in it yet. The next step adds Parachute's two policy rules.",
      `Its address is fixed by your wallet address and slot ${index}, so this page finds it again from any device.`,
    ],
    build: {
      kind: "soroban",
      op: Operation.createCustomContract({
        address: new Address(owner),
        wasmHash: Buffer.from(oz.accountWasm, "hex"),
        salt: Buffer.from(ozSalt(index)),
        constructorArgs: [sv.vec([ozDelegated(owner)]), xdr.ScVal.scvMap([])],
      }),
    },
  };
}

/**
 * One of the two Parachute rules: add_context_rule(CallContract(target), name,
 * no expiry, no signers, { policy: () }). The policy's install refuses any
 * other rule type (WrongRuleType 721).
 */
export function ozRulePlan(st: Deployment, oz: OzPolicy, owner: string, account: string, ownerRule: number, which: "pool" | "debt", n: number, of: number, passphrase: string): Plan {
  const target = which === "pool" ? st.contracts.pool! : st.assets.pusd!.sac;
  const code = st.assets.pusd!.code;
  return {
    id: `oz-rule-${which}`,
    title: `Add Parachute's policy rules (${n} of ${of})`,
    summary: [
      which === "pool"
        ? "A rule for calls to the Blend pool, with no signers and Parachute's policy as its only check. The policy approves one call only: a repay of your own debt from your own reserve, for at most the amount the guard armed, in the ledger it armed it."
        : `A rule for ${code} transfers, with no signers and Parachute's policy as its only check. The policy approves two transfers only: the pool pulling the repay it just approved, and the keeper's fee the guard armed, each once.`,
      "Everything else your account does still needs your wallet's signature: these rules add no signer.",
      of > 1 && n < of ? "The second rule is prepared after this one lands: its id follows this one's." : "With both rules in, a keeper can rescue the loan once you register it with the guard.",
    ],
    build: {
      kind: "soroban",
      op: call(account, "add_context_rule", [
        ozCallContract(target),
        sv.str(which === "pool" ? OZ_RULE_NAMES.pool : OZ_RULE_NAMES.debt),
        xdr.ScVal.scvVoid(),
        sv.vec([]),
        xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sv.addr(oz.policy), val: xdr.ScVal.scvVoid() })]),
      ]),
      custom: ozOwnerSigner(account, owner, ownerRule, passphrase),
    },
  };
}

/** Remove a Parachute rule left from a replaced policy: account.remove_context_rule(id), which uninstalls that policy from the rule. */
export function ozRemoveRulePlan(owner: string, account: string, ownerRule: number, ruleId: number, oldPolicies: string[], passphrase: string): Plan {
  return {
    id: "oz-rule-remove",
    title: `Remove an old Parachute rule (rule ${ruleId})`,
    summary: [
      `Rule ${ruleId} points at a Parachute policy that has been replaced (${oldPolicies.map(short).join(", ")}). Removing it takes that policy off your account; the new rules are added next.`,
      "A pause you set in the new policy stays set when its rules are removed and added again: only resume lifts it.",
    ],
    build: { kind: "soroban", op: call(account, "remove_context_rule", [sv.u32(ruleId)]), custom: ozOwnerSigner(account, owner, ownerRule, passphrase) },
  };
}

// ---------- keeping the rules alive ----------
//
// A public keeper pays rent for an OZ account's two Parachute rules
// (ContextRuleData) and the PolicyData they name only once those entries live
// more than WATCHED_EXTEND_WITHIN_LEDGERS (30 days) past the latest ledger
// (ttl.ts dependencyEntries, ozUpkeep): a stranger's account costs a keeper
// nothing until its owner has paid for that much. OZ v0.8.0 never gets them
// there by itself: add_context_rule writes them at the network's minimum
// persistent TTL, and each read extends one to 30 days only when it has under
// 29 left (packages/accounts/src/smart_account/mod.rs:570-571,
// SMART_ACCOUNT_EXTEND_AMOUNT and SMART_ACCOUNT_TTL_THRESHOLD; storage.rs
// get_persistent_entry). So the owner extends them once, right after adding
// the rules, with ozExtendRules.

/** The ledger keys ozExtendRules extends: both rules' ContextRuleData and each PolicyData they name, and how long the shortest of them lives. */
export async function ozRuleTtlEntries(c: Chain, account: string, rules: { pool: number; debt: number }): Promise<{ keys: xdr.LedgerKey[]; latestLedger: number; liveUntil: number }> {
  const ruleKeys = [ozAccountKey(account, "ContextRuleData", rules.pool), ozAccountKey(account, "ContextRuleData", rules.debt)];
  const r = await c.server.getLedgerEntries(...ruleKeys);
  const byKey = new Map(r.entries.map((e) => [e.key.toXDR("base64"), e]));
  const lives: number[] = [];
  const policyIds = new Set<number>();
  for (const [i, k] of ruleKeys.entries()) {
    const e = byKey.get(k.toXDR("base64"));
    const rule = e && ozRuleEntry(e.val);
    if (!e || !rule) throw new Error(`${short(account)} has no context rule ${i === 0 ? rules.pool : rules.debt}`);
    lives.push(e.liveUntilLedgerSeq ?? 0);
    for (const p of rule.policies) policyIds.add(p);
  }
  const policyKeys = [...policyIds].map((id) => ozAccountKey(account, "PolicyData", id));
  const p = policyKeys.length ? await c.server.getLedgerEntries(...policyKeys) : { entries: [], latestLedger: r.latestLedger };
  for (const e of p.entries) lives.push(e.liveUntilLedgerSeq ?? 0);
  if (p.entries.length < policyKeys.length) lives.push(0);
  return { keys: [...ruleKeys, ...policyKeys], latestLedger: Math.max(r.latestLedger, p.latestLedger), liveUntil: Math.min(...lives) };
}

/**
 * One ExtendFootprintTTL from `payer` (the owner) over the account's two
 * Parachute rules and the PolicyData they name, extended to the network's
 * maxEntryTtl - 1 (the most ExtendFootprintTTLOp accepts; 180 days on testnet):
 * past the 30 days a public keeper needs before it keeps them alive. It needs
 * no authorization, only the payer's signature on the transaction. Simulated
 * and assembled; the caller signs and sends it.
 */
export async function ozExtendRules(c: Chain, payer: string, account: string, rules: { pool: number; debt: number }): Promise<Transaction> {
  const [{ keys }, { maxEntryTtl }] = await Promise.all([ozRuleTtlEntries(c, account, rules), stateArchival(c)]);
  return prepareFootprintTx(c, payer, Operation.extendFootprintTtl({ extendTo: maxEntryTtl - 1 }), new SorobanDataBuilder().setReadOnly(keys).build(), "extend the Parachute rules");
}

/** True while the rules live too short for a public keeper to keep them alive (OzStatus.rulesLive). */
export const ozRulesShort = (o: OzStatus | null | undefined): boolean => !!o?.rulesLive && o.rulesLive.liveUntil - o.rulesLive.latestLedger <= WATCHED_EXTEND_WITHIN_LEDGERS;

/** /protect's step for ozExtendRules, once both rules are in. */
export function ozExtendPlan(account: string, rules: { pool: number; debt: number }): Plan {
  return {
    id: "oz-rule-ttl",
    title: "Keep the Parachute rules alive",
    summary: [
      `Pays the rent for your two Parachute rules (rules ${rules.pool} and ${rules.debt}) and the policy entry they name for about 180 days, the most the network allows. It changes nothing else and needs no authorization from your account.`,
      `The public keepers keep a smart account's rules alive only once they live more than ${WATCHED_EXTEND_WITHIN_LEDGERS / LEDGERS_PER_DAY} days: OpenZeppelin's account extends them to 30 days when it reads them, never further. From there the keepers extend them before they run out.`,
    ],
    build: { kind: "oz-extend", account, rules },
  };
}

/**
 * Any plan as a transaction from `source`, simulated and assembled, for the
 * caller to sign. `recordOnly`: its account entries left unsigned, for a
 * readback before a passkey signs (chain.ts InvokeOpts.recordOnly).
 */
export async function preparePlan(c: Chain, source: string, plan: Plan, o: { recordOnly?: boolean } = {}): Promise<Transaction> {
  const b = plan.build;
  if (b.kind === "soroban") return prepareOp(c, source, b.op, plan.title, { ...planOpts(b), recordOnly: o.recordOnly });
  if (b.kind === "classic") return prepareClassic(c, source, b.ops);
  return ozExtendRules(c, source, b.account, b.rules);
}

/** Pause or resume through the policy: policy.set_paused(account, paused), which the account authorizes (its Default rule). */
export function ozPausePlan(oz: OzPolicy, owner: string, account: string, ownerRule: number, paused: boolean, passphrase: string): Plan {
  return {
    id: paused ? "pause" : "resume",
    title: paused ? "Pause protection" : "Resume protection",
    summary: paused
      ? ["The Parachute policy refuses every rescue of this account until you resume. Your guard settings and rules stay as they are.", "Blend can still liquidate the loan while protection is paused."]
      : ["The Parachute policy approves rescues again when the loan falls below the trigger."],
    build: { kind: "soroban", op: call(oz.policy, "set_paused", [sv.addr(account), sv.bool(paused)]), custom: ozOwnerSigner(account, owner, ownerRule, passphrase) },
  };
}

// ---------- moving a wallet loan in ----------

export type OzMove = {
  wallet: string;
  account: string;
  /** the wallet's XLM collateral and PUSD debt on the pool, underlying units */
  wc: bigint;
  wd: bigint;
  walletHf: bigint;
  /** XLM the wallet can spend (balance less what it keeps for fees) */
  freeXlm: bigint;
  walletPusd: bigint;
  /** the account's own position (after the first move transaction it holds the loan) */
  ac: bigint;
  ad: bigint;
  problems: string[];
};

/** XLM the wallet keeps for fees and reserves when it supplies for the account. */
export const OZ_MOVE_KEEP = 50n * S7;

type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
type ReserveRead = { config: { index: number }; data: { b_rate: bigint; d_rate: bigint } };

export async function readOzMove(c: Chain, st: Deployment, wallet: string, account: string): Promise<OzMove> {
  const pool = st.contracts.pool!;
  const xlm = st.assets.xlm!.sac;
  const pusd = st.assets.pusd!.sac;
  const [market, rx, rp, pw, pa, bx, bp, auction] = await Promise.all([
    readMarketView(c, st),
    view<ReserveRead>(c, pool, "get_reserve", [sv.addr(xlm)]),
    view<ReserveRead>(c, pool, "get_reserve", [sv.addr(pusd)]),
    view<Positions>(c, pool, "get_positions", [sv.addr(wallet)]),
    view<Positions>(c, pool, "get_positions", [sv.addr(account)]),
    view<bigint>(c, xlm, "balance", [sv.addr(wallet)]).catch(() => 0n),
    view<bigint>(c, pusd, "balance", [sv.addr(wallet)]).catch(() => 0n),
    view<unknown>(c, pool, "get_auction", [sv.u32(0), sv.addr(wallet)]).then(() => true, () => false),
  ]);
  const xi = String(rx.config.index);
  const pi = String(rp.config.index);
  const coll = (p: Positions) => mulFloor(BigInt(p.collateral[xi] ?? 0n), BigInt(rx.data.b_rate), SCALAR_12);
  const debt = (p: Positions) => mulCeil(BigInt(p.liabilities[pi] ?? 0n), BigInt(rp.data.d_rate), SCALAR_12);
  const wc = coll(pw);
  const wd = debt(pw);
  const problems: string[] = [];
  const otherColl = Object.entries(pw.collateral).filter(([k, v]) => k !== xi && BigInt(v) > 0n).length;
  const otherDebt = Object.entries(pw.liabilities).filter(([k, v]) => k !== pi && BigInt(v) > 0n).length;
  if (otherColl) problems.push(`the wallet has collateral in ${otherColl} other reserve(s): only ${st.assets.xlm!.code} collateral moves`);
  if (otherDebt) problems.push(`the wallet owes ${otherDebt} other reserve(s): only ${st.assets.pusd!.code} debt moves`);
  if (auction) problems.push("Blend has a liquidation auction open on the wallet's loan");
  const freeXlm = BigInt(bx) - OZ_MOVE_KEEP > 0n ? BigInt(bx) - OZ_MOVE_KEEP : 0n;
  const ad = debt(pa);
  // Once the account holds the loan (after transaction 1) the wallet's own XLM is no longer needed.
  if (ad === 0n && wc > freeXlm) {
    problems.push(`the account supplies your wallet's ${fmtAmount(wc)} XLM of collateral from your wallet's free XLM before your wallet withdraws its own, and your wallet has ${fmtAmount(freeXlm)} XLM free (it keeps ${fmtAmount(OZ_MOVE_KEEP)} for fees)`);
  }
  return { wallet, account, wc, wd, walletHf: wd === 0n ? HF_NO_DEBT : hfFrom(wc, wd, market), freeXlm, walletPusd: BigInt(bp), ac: coll(pa), ad, problems };
}

/** Which move transaction comes next: the account takes the loan over, then the wallet closes its own. */
export const ozMoveStep = (m: OzMove): "open" | "close" => (m.ad > 0n ? "close" : "open");

/**
 * Move transaction 1: submit(from account, spender wallet, to wallet,
 * [supply collateral wc XLM, borrow wd PUSD]). The account's loan opens at the
 * wallet's health factor; the wallet pays the XLM and receives the PUSD. The
 * account authorizes through the wallet's rule, the wallet as the spender with
 * its own transaction signature.
 */
export function ozMoveOpenPlan(st: Deployment, m: OzMove, ownerRule: number, passphrase: string): Plan {
  const reqs = [request(REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, m.wc), request(REQ.BORROW, st.assets.pusd!.sac, m.wd)];
  return {
    id: "oz-move-open",
    title: "Move your loan: transaction 1 of 2",
    summary: [
      `Your smart account opens the same loan: it supplies ${fmtAmount(m.wc)} XLM (paid from your wallet's free XLM) and borrows ${fmtAmount(m.wd)} ${st.assets.pusd!.code}, which goes to your wallet. It starts at your wallet loan's health factor, ${fmtHf(m.walletHf)}.`,
      "Transaction 2 repays your wallet's loan with that PUSD and gives your wallet its XLM collateral back. If you stop here, you just have two loans, each as healthy as the one you had.",
    ],
    build: {
      kind: "soroban",
      op: call(st.contracts.pool!, "submit", [sv.addr(m.account), sv.addr(m.wallet), sv.addr(m.wallet), sv.vec(reqs)]),
      custom: ozOwnerSigner(m.account, m.wallet, ownerRule, passphrase),
      readWrite: blendEmissionKeys(st.contracts.pool!),
      cpuMarginPct: POOL_SUBMIT_CPU_MARGIN_PCT,
    },
  };
}

/** Over the debt read now, for the interest of the ledgers until it lands; Blend refunds what is not owed (actions.rs:426-431). */
export const ozRepayHeadroom = (debt: bigint): bigint => debt / 1_000n + S7 / 100n;

/**
 * Move transaction 2: the wallet repays all its debt and withdraws all its
 * collateral (i64::MAX: Blend caps a withdrawal at the position,
 * actions.rs:371-376). Only the wallet authorizes it.
 */
export function ozMoveClosePlan(st: Deployment, m: OzMove): Plan {
  const want = m.wd + ozRepayHeadroom(m.wd);
  const repay = want < m.walletPusd ? want : m.walletPusd;
  const reqs = [request(REQ.REPAY, st.assets.pusd!.sac, repay), request(REQ.WITHDRAW_COLLATERAL, st.assets.xlm!.sac, 9_223_372_036_854_775_807n)];
  return {
    id: "oz-move-close",
    title: "Move your loan: transaction 2 of 2",
    summary: [
      `Your wallet repays its ${fmtAmount(m.wd)} ${st.assets.pusd!.code} of debt (it sends up to ${fmtAmount(repay)}; Blend sends back what is not owed) and withdraws all its ${fmtAmount(m.wc)} XLM of collateral.`,
      "After this your wallet owes nothing on the pool and the loan is in your smart account.",
    ],
    build: { kind: "soroban", op: call(st.contracts.pool!, "submit", [sv.addr(m.wallet), sv.addr(m.wallet), sv.addr(m.wallet), sv.vec(reqs)]), readWrite: blendEmissionKeys(st.contracts.pool!), cpuMarginPct: POOL_SUBMIT_CPU_MARGIN_PCT },
  };
}

// ---------- the keeper's side, for the crash drill ----------

/**
 * A rescue of an OZ account: guard.rescue(account, keeper, amount, fee) at the
 * guard's quote, recorded with record_allow_nonroot (the account's trees start
 * at pool.submit and the debt transfer, below the guard), each account entry
 * signed with no signers and the Parachute rule ids (the policy decides), then
 * enforce-simulated, assembled with the pool's emission entries read-write,
 * signed and sent. The spike's rescue tx b477063d has exactly these entries.
 */
export async function ozRescue(c: Chain, st: Deployment, oz: OzPolicy, kp: Keypair, account: string): Promise<{ hash: string; report: Report }> {
  const ready = await ozPrepareRescue(c, st, oz, kp, account);
  const sent = await sendAndPoll(c, ready, "rescue (OpenZeppelin smart account)");
  return { hash: sent.hash, report: scValToNative(sent.ret!) as Report };
}

/**
 * ozRescue up to the signed transaction, nothing sent: a refusal (the policy
 * paused, a rule gone) throws here, from the simulation.
 */
export async function ozPrepareRescue(c: Chain, st: Deployment, oz: OzPolicy, kp: Keypair, account: string): Promise<Transaction> {
  const s = ozStack(st, oz);
  const me = kp.publicKey();
  const guard = s.contracts.guard!;
  const pool = s.contracts.pool!;
  const rules = await ozRules(c, me, oz.policy, account);
  if (!rules) throw new Error("the account does not have both Parachute rules: nothing can approve a rescue");
  const q = await read<Quote>(c, me, guard, "quote", [sv.addr(account)]);
  const op = call(guard, "rescue", [sv.addr(account), sv.addr(me), sv.i128(q.amount), sv.i128(q.suggested_fee)]);
  const seq = (await c.server.getAccount(me)).sequenceNumber();
  const build = (o: xdr.Operation) => new TransactionBuilder(new Account(me, seq), { fee: BASE_FEE, networkPassphrase: c.passphrase }).addOperation(o).setTimeout(120).build();
  const tx = build(op);
  const sim = await c.server.simulateTransaction(tx, undefined, "record_allow_nonroot");
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw simError("rescue: recording simulation", sim);
  const validUntil = sim.latestLedger + 60;
  const auth = await ozRescueAuth(sim.result.auth, { account, rules, pool, validUntil, passphrase: c.passphrase, fee: q.suggested_fee });
  const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
  const tx2 = build(Operation.invokeHostFunction({ func, auth }));
  const sim2 = await c.server.simulateTransaction(tx2, undefined, "enforce");
  if (!rpc.Api.isSimulationSuccess(sim2)) throw simError("rescue: enforce simulation", sim2);
  const { ready } = assembleRescue(tx2, sim2, pool);
  ready.sign(kp);
  return ready;
}

/** A failed simulation as a SimFailed, so describeError names each contract error in it. */
function simError(what: string, sim: rpc.Api.SimulateTransactionResponse): Error {
  const err = (sim as rpc.Api.SimulateTransactionErrorResponse).error ?? "no result";
  return new SimFailed(`${what} failed\n${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
}
