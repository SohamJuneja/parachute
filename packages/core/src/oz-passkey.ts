// "Protect with a passkey": an OpenZeppelin smart account whose one owner is a
// passkey (Face ID, Touch ID, Windows Hello), made and signed for through SDF's
// Smart Account Kit (smart-account-kit, PASSKEY_KIT.version). Browser-safe; a
// separate entry (@parachute/core/passkey), so the keepers never load the kit.
//
// The account is the same one the wallet path deploys: OpenZeppelin Contracts
// for Stellar v0.8.0's multisig example (wasm.oz_account), whose constructor
// takes (signers, policies) for its Default rule 0. The kit deploys it with one
// signer, Signer::External(SDF's WebAuthn verifier, P-256 public key ++
// credential id), so the passkey alone signs for rule 0. Then the OZ steps are
// the wallet path's (oz-protect.ts), with the passkey as the account's signer:
// the two Parachute rules (no signers, Parachute's policy), their rent, the
// loan, the registration, pause and resume. A keeper's rescue never involves
// the passkey: the Parachute rules have no signers and the policy decides
// (oz.ts ozRescueAuth), so keepers treat this account as any OZ account.
//
// Fees: a key the page keeps in the browser (the fee key, funded by friendbot)
// is every transaction's source, so it pays the fees and signs the envelope;
// the passkey signs the account's authorization entries. The kit's deployer is
// that key too (deployerSecret), so it deploys the account and the account's
// address follows from it and the passkey's credential id. The fee key has no
// say over the account: it is no signer on any rule.
// Why not OpenZeppelin Relayer (Channels): the kit's fee sponsoring goes
// through a relayer proxy, and SDF's testnet proxy
// (smart-account-relayer-proxy.sdf-ecosystem.workers.dev, relayer-proxy/
// wrangler.toml in the kit's repo) sponsors only its own origin, the kit's own
// account builds (not wasm.oz_account) and a wallet's calls on itself (not
// pool.submit or guard.register). The rules' rent is an ExtendFootprintTTL
// operation, which Channels' { func, auth } submission cannot carry.
//
// Signing: an entry whose root is the account's own add_context_rule or
// remove_context_rule goes through the kit's admin path (kit.signAdmin on an
// AssembledTransaction of the same call: the kit refuses wallet mutations on
// its generic path); every other entry through kit.signAuthEntry. Either way
// the passkey signs the account's AuthDigestPreimage (the kit's "preimage-v1",
// as v0.8.0 builds it) with the owner's rule id for each context.

import { Address, contract, Keypair, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { type AuthDigestScheme, MemoryStorage, SmartAccountKit, type StorageAdapter } from "smart-account-kit";
import type { CustomSigner } from "./chain.ts";
import { ozContexts } from "./oz.ts";
import { ozExternal } from "./oz-protect.ts";
import type { Plan } from "./protect.ts";

/** The kit this path is built on, and what SDF says of it. */
export const PASSKEY_KIT = {
  name: "smart-account-kit",
  version: "0.11.1",
  repo: "https://github.com/stellar/smart-account-kit",
  release: "https://github.com/stellar/smart-account-kit/releases/tag/v0.11.1",
  /** the kit's README, "Security status" (v0.11.1) */
  audit:
    "SDF's Smart Account Kit is unaudited: its README says the SDK, demo, relayer proxy and indexer integration have not received an independent third-party security audit. OpenZeppelin's audit of the smart-account contracts (rc v0.7.0) has a different scope.",
  /**
   * SDF's WebAuthn verifier on testnet, the kit's default (demo/.env.example
   * VITE_WEBAUTHN_VERIFIER_ADDRESS, docs/deployments-protocol-27-2026-07-09.md;
   * stellar-contracts 1e513890). It checks a passkey signature for the account.
   */
  verifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
} as const;

/** The account functions the kit signs only on its admin path (smart-account-kit dist/kit/auth-payload.js WALLET_MUTATION_FUNCTIONS). */
const ADMIN = new Set(["execute", "upgrade", "add_policy", "remove_policy", "add_signer", "remove_signer", "add_context_rule", "remove_context_rule", "batch_add_signer", "update_context_rule_name", "update_context_rule_valid_until"]);

/** The WebAuthn calls the kit makes (@simplewebauthn/browser's, or a test's). */
export type WebAuthnImpl = NonNullable<ConstructorParameters<typeof SmartAccountKit>[0]["webAuthn"]>;

export type PasskeyKitOptions = {
  rpcUrl: string;
  passphrase: string;
  /** wasm.oz_account: the kit deploys it and signs only for accounts that run it */
  accountWasm: string;
  /** the fee key: every transaction's source, and the kit's deployer */
  feeSecret: string;
  /** where the kit keeps the passkey's credential and session (IndexedDB in the browser; memory by default) */
  storage?: StorageAdapter;
  /** a test's WebAuthn (scripts/lib/soft-passkey.ts); the browser's by default */
  webAuthn?: WebAuthnImpl;
  /** the passkey's relying party: the page's host by default */
  rpId?: string;
  rpName?: string;
  /** origins accepted when the kit checks a passkey against an account: the page's by default */
  allowedOrigins?: string[];
};

/**
 * The kit set up for wasm.oz_account. v0.8.0 builds the digest a signer signs
 * as AuthDigestPreimage { account, signature_payload, context_rule_ids }
 * (oz.ts ozDigestPreimage): the kit's "preimage-v1", named here because the
 * kit maps only its own builds. No relayer (the fee key pays), no indexer.
 */
export function passkeyKit(o: PasskeyKitOptions): SmartAccountKit {
  const wasm = o.accountWasm.toLowerCase();
  const scheme: AuthDigestScheme = "preimage-v1";
  return new SmartAccountKit({
    rpcUrl: o.rpcUrl,
    networkPassphrase: o.passphrase,
    accountWasmHash: wasm,
    acceptedWasmHashes: [wasm],
    acceptedBirthWasmHashes: [wasm],
    authDigestSchemes: { [wasm]: scheme },
    webauthnVerifierAddress: PASSKEY_KIT.verifier,
    deployerSecret: o.feeSecret,
    storage: o.storage ?? new MemoryStorage(),
    indexerUrl: false,
    rpName: o.rpName ?? "Parachute",
    ...(o.webAuthn ? { webAuthn: o.webAuthn } : {}),
    ...(o.rpId ? { rpId: o.rpId } : {}),
    ...(o.allowedOrigins ? { allowedOrigins: o.allowedOrigins } : {}),
  });
}

/** The passkey's on-chain signer: External(WebAuthn verifier, uncompressed P-256 public key ++ credential id), as the kit deploys it (utils.js buildKeyData). */
export function passkeySigner(publicKey: Uint8Array, credentialId: string): xdr.ScVal {
  return ozExternal(PASSKEY_KIT.verifier, Buffer.concat([Buffer.from(publicKey), Buffer.from(credentialId, "base64url")]));
}

/** The connected passkey's signer, read from the kit's storage. */
export async function connectedSigner(kit: SmartAccountKit, storage: StorageAdapter): Promise<xdr.ScVal> {
  const id = kit.credentialId;
  if (!id) throw new Error("no passkey is connected");
  const cred = await storage.get(id);
  if (!cred?.publicKey) throw new Error("the connected passkey has no stored public key");
  return passkeySigner(cred.publicKey, id);
}

// deno-lint-ignore no-explicit-any
type X = any;

/**
 * The prepareOp signer for the account's entries: the passkey signs each one
 * through `ruleId` (the passkey's Default rule) for every context. The page
 * calls it once the visitor has read the transaction back; the passkey
 * prompts here, once per entry.
 */
export function ozPasskeySigner(kit: SmartAccountKit, o: { account: string; ruleId: number; source: string; rpcUrl: string; passphrase: string }): CustomSigner {
  return async (entry, validUntil) => {
    const ruleIds = ozContexts(entry.rootInvocation).map(() => o.ruleId);
    const f = (entry.rootInvocation as X).function;
    const call = f.type === "sorobanAuthorizedFunctionTypeContractFn" ? (f.value as xdr.InvokeContractArgs) : null;
    const target = call ? Address.fromScAddress(call.contractAddress).toString() : null;
    const fn = call ? String(call.functionName) : "";
    if (target !== o.account || !ADMIN.has(fn)) return kit.signAuthEntry(entry, { contextRuleIds: ruleIds, expiration: validUntil });
    // The kit's admin path: an AssembledTransaction of the same call, from the same source.
    const at = await contract.AssembledTransaction.build({
      contractId: o.account,
      method: fn,
      args: call!.args,
      networkPassphrase: o.passphrase,
      rpcUrl: o.rpcUrl,
      publicKey: o.source,
      parseResultXdr: (v: xdr.ScVal) => v,
    });
    await kit.signAdmin(at, { expiration: validUntil, resolveContextRuleIds: () => ruleIds });
    const auth = ((at.built!.operations[0] as X).auth ?? []) as xdr.SorobanAuthorizationEntry[];
    const mine = auth.filter((e) => (e.credentials as X).type !== "sorobanCredentialsSourceAccount" && Address.fromScAddress((e.credentials as X).value.address).toString() === o.account);
    if (mine.length !== 1) throw new Error(`the kit signed ${mine.length} entries for ${o.account}, expected 1`);
    if (mine[0]!.rootInvocation.toXDR("base64") !== entry.rootInvocation.toXDR("base64")) throw new Error("the kit signed a different call than the one read back");
    return mine[0]!;
  };
}

/**
 * A plan made for the wallet path (oz-protect.ts, protect.ts), with the
 * account's signer swapped for the passkey's: the account's owner path
 * (owners[account]) or its OZ owner signer (custom[account]) becomes `signer`.
 * Plans that need no account authorization pass through.
 */
export function ozPasskeyPlan(plan: Plan, account: string, signer: CustomSigner): Plan {
  if (plan.build.kind !== "soroban") return plan;
  const { owners, custom, ...rest } = plan.build;
  if (!owners?.[account] && !custom?.[account]) return plan;
  const others = Object.fromEntries(Object.entries(owners ?? {}).filter(([k]) => k !== account));
  return { ...plan, build: { ...rest, ...(Object.keys(others).length ? { owners: others } : {}), custom: { ...(custom ?? {}), [account]: signer } } };
}

/** A fresh fee key's secret, for pages and drills that keep their own. */
export const newFeeSecret = (): string => Keypair.random().secret();
