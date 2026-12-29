// OpenZeppelin smart accounts (OpenZeppelin Contracts for Stellar v0.8.0, commit ddc327eb) protected
// by the frozen guard through the Parachute policy (contracts/oz/policy).
//
// The OZ types, as their ScVal (packages/accounts/src/smart_account/storage.rs, v0.8.0):
// - Signer::Delegated(Address): vec [symbol "Delegated", address]
// - ContextRuleType::CallContract(Address): vec [symbol "CallContract", address]
// - AuthPayload { signers: Map<Signer, Bytes>, context_rule_ids: Vec<u32> }: the account's
//   `__check_auth` signature; one rule id per authorized context, depth first (do_check_auth,
//   storage.rs:629-689)
// - AuthDigestPreimage { account, signature_payload: BytesN<32>, context_rule_ids }: what a
//   Delegated signer authorizes, `signer.require_auth_for_args((preimage,))` (storage.rs:396-412)
//
// A keeper's rescue: guard.rescue records two entries for the account (pool.submit with the pool's
// pull nested, and the fee transfer). Each gets an AuthPayload with no signers and the policy's
// rule ids from `rules(account)`: [pool, debt] and [debt]. Nothing is signed.
//
// Browser-safe: no Node built-ins.

import { Address, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { authAddress, type Chain, read, sv } from "./chain.ts";
import type { Deployment } from "./deployment.ts";

export const OZ_RELEASE = "OpenZeppelin/stellar-contracts v0.8.0 (ddc327eb92d63709436da3a8455f641c2d5476c5)";
/** The names the drill and /protect give the two Parachute rules. The policy and keepers ignore names. */
export const OZ_RULE_NAMES = { pool: "parachute pool", debt: "parachute debt" } as const;
/** The account's Default rule, made by the multisig example's constructor (id 0). */
export const OZ_DEFAULT_RULE = 0;

// ---------- ScVal builders ----------

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32s = (ids: number[]) => sv.vec(ids.map((i) => sv.u32(i)));

/** Signer::Delegated(Address) */
export const ozDelegated = (g: string): xdr.ScVal => sv.vec([sym("Delegated"), sv.addr(g)]);
/** ContextRuleType::CallContract(Address) */
export const ozCallContract = (contract: string): xdr.ScVal => sv.vec([sym("CallContract"), sv.addr(contract)]);
/** AuthPayload { signers, context_rule_ids }; each signer maps to empty Bytes (a Delegated signer
 *  authorizes through its own entry, not through these bytes). */
export const ozAuthPayload = (signers: xdr.ScVal[], ruleIds: number[]): xdr.ScVal =>
  sv.struct({
    context_rule_ids: u32s(ruleIds),
    signers: xdr.ScVal.scvMap(signers.map((s) => new xdr.ScMapEntry({ key: s, val: xdr.ScVal.scvBytes(Buffer.alloc(0)) }))),
  });
/** AuthDigestPreimage { account, signature_payload, context_rule_ids } */
export const ozDigestPreimage = (account: string, payload: Uint8Array, ruleIds: number[]): xdr.ScVal =>
  sv.struct({ account: sv.addr(account), context_rule_ids: u32s(ruleIds), signature_payload: xdr.ScVal.scvBytes(Buffer.from(payload)) });

// SDK 17.4 XDR objects expose fields as properties ({ type, value } for unions), as the rest of core reads them.
// deno-lint-ignore no-explicit-any
type X = any;

/** The contract of every invocation in an entry's tree, depth first: the order of the account's
 *  auth contexts, so the order of `context_rule_ids`. A create-contract context reads "create". */
export function ozContexts(inv: xdr.SorobanAuthorizedInvocation): string[] {
  const f = (inv as X).function;
  const here = f.type === "sorobanAuthorizedFunctionTypeContractFn" ? Address.fromScAddress(f.value.contractAddress).toString() : "create";
  return [here, ...((inv as X).subInvocations as xdr.SorobanAuthorizedInvocation[]).flatMap(ozContexts)];
}

// ---------- entries ----------

/**
 * Owner path for one recorded OZ account entry: the account's entry, signed with an AuthPayload
 * naming `Delegated(owner)` and the rules, and the owner's own entry for
 * `account.__check_auth(AuthDigestPreimage)`, with source-account credentials. So the owner must
 * be the transaction's source: its transaction signature covers both.
 */
export async function ozOwnerEntries(
  entry: xdr.SorobanAuthorizationEntry,
  o: { account: string; owner: string; ruleIds: number[]; validUntil: number; passphrase: string },
): Promise<xdr.SorobanAuthorizationEntry[]> {
  let payload: Uint8Array | undefined;
  const signed = await authorizeEntry(
    entry,
    async (_pre, p) => {
      payload = p;
      return { signatureScVal: ozAuthPayload([ozDelegated(o.owner)], o.ruleIds) };
    },
    o.validUntil,
    o.passphrase,
  );
  if (!payload) throw new Error("ozOwnerEntries: the SDK built no payload");
  const root = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(o.account).toScAddress(), functionName: "__check_auth", args: [ozDigestPreimage(o.account, payload, o.ruleIds)] }),
    ),
    subInvocations: [],
  });
  return [signed, new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root })];
}

/** A keeper's OZ entry: an AuthPayload with no signers and the given rule ids. */
export function ozKeeperEntry(entry: xdr.SorobanAuthorizationEntry, ruleIds: number[], validUntil: number, passphrase: string): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(entry, async () => ({ signatureScVal: ozAuthPayload([], ruleIds) }), validUntil, passphrase);
}

/** The rule id of each context in a rescue entry: the pool rule for the pool, the debt rule otherwise. */
export function ozRescueRuleIds(entry: xdr.SorobanAuthorizationEntry, rules: { pool: number; debt: number }, pool: string): number[] {
  return ozContexts(entry.rootInvocation).map((c) => (c === pool ? rules.pool : rules.debt));
}

/**
 * The auth list for `guard.rescue` on an OZ account, from a `record_allow_nonroot` simulation's
 * entries: the account's entries get keeper payloads, the rest stay. Expects one entry when the fee
 * is 0, two otherwise, and no other address.
 */
export async function ozRescueAuth(
  entries: xdr.SorobanAuthorizationEntry[],
  o: { account: string; rules: { pool: number; debt: number }; pool: string; validUntil: number; passphrase: string; fee: bigint },
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const isSource = (e: xdr.SorobanAuthorizationEntry) => (e.credentials as X).type === "sorobanCredentialsSourceAccount";
  const isAccount = (e: xdr.SorobanAuthorizationEntry) => !isSource(e) && Address.fromScAddress(authAddress(e)).toString() === o.account;
  const other = entries.filter((e) => !isSource(e) && !isAccount(e));
  if (other.length) throw new Error(`ozRescueAuth: unexpected auth entries for other addresses: ${other.length}`);
  const mine = entries.filter(isAccount).length;
  const expected = o.fee > 0n ? 2 : 1;
  if (mine !== expected) throw new Error(`ozRescueAuth: expected ${expected} account entries, got ${mine}`);
  return Promise.all(entries.map((e) => (isAccount(e) ? ozKeeperEntry(e, ozRescueRuleIds(e, o.rules, o.pool), o.validUntil, o.passphrase) : e)));
}

// ---------- policy reads ----------

/** The policy's rule ids for an account, or undefined until both rules have the policy (NotInstalled 701). */
export async function ozRules(c: Chain, source: string, policy: string, account: string): Promise<{ pool: number; debt: number } | undefined> {
  try {
    const r = await read<{ pool: number; debt: number }>(c, source, policy, "rules", [sv.addr(account)]);
    return { pool: Number(r.pool), debt: Number(r.debt) };
  } catch (e) {
    if (/Error\(Contract, #701\)/.test(String((e as Error).message ?? e))) return undefined;
    throw e;
  }
}

/** True while the account's owner has paused rescues on the policy. */
export function ozPaused(c: Chain, source: string, policy: string, account: string): Promise<boolean> {
  return read<boolean>(c, source, policy, "paused", [sv.addr(account)]);
}

// ---------- keepers: which accounts, and how to authorize them ----------

/**
 * The account cannot be rescued by this keeper as it stands: an OZ account
 * whose policy reports no rules, or an address of an unknown type. The keeper
 * skips it and logs it once; it does not fail the run.
 */
export class NotProtected extends Error {}

/** The two rule ids an OZ account gave the Parachute policy (`rules(account)`). */
export type OzRules = { pool: number; debt: number };

/**
 * How a keeper authorizes an account's side of guard.rescue: a Parachute
 * account through the rescue delegate (the CAP-71 wrap), an OZ account through
 * the policy's rule ids (ozRescueAuth).
 */
export type AccountAuth = { type: "parachute"; delegate: string } | { type: "oz"; policy: string };

/** The OZ smart-account wasm the keepers accept: `wasm.oz_account` (the v0.8.0 multisig example, contracts/oz/account). */
export function ozWasms(st: Pick<Deployment, "wasm">): Set<string> {
  return new Set([st.wasm.oz_account].filter((h): h is string => !!h));
}

/** The guard pair's Parachute policy (`contracts.oz_policy`), when one is deployed. */
export function policyOf(st: Pick<Deployment, "contracts">): string | undefined {
  return st.contracts.oz_policy || undefined;
}

/** What an address's code makes it for a keeper. */
export type AccountType = "parachute" | "oz" | "unknown";

/** "parachute" for our account wasm, "oz" for a known OZ smart-account wasm, "unknown" for anything else (null: a built-in executable). */
export function accountType(hash: string | null | undefined, accountWasm: string, oz: ReadonlySet<string>): AccountType {
  if (hash && hash === accountWasm) return "parachute";
  if (hash && oz.has(hash)) return "oz";
  return "unknown";
}
