// npm test: the passkey path's pieces (oz-passkey.ts) that need no network: the passkey's on-chain
// signer, the plan swap, how the passkey signer routes an entry to the kit, and sameHostFunction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Address, contract, Keypair, Networks, Operation, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { type CustomSigner, sameHostFunction } from "./chain.ts";
import { ozExternal, ozPausePlan, ozRulePlan, type OzPolicy } from "./oz-protect.ts";
import { fromBase64Url, ozPasskeyPlan, ozPasskeySigner, PASSKEY_KIT, passkeySigner, type SmartAccountKit } from "./oz-passkey.ts";
import { openPlan, trustlinePlan } from "./protect.ts";
import type { Deployment } from "./deployment.ts";

const cid = (b: number) => StrKey.encodeContract(Buffer.alloc(32, b));
const POOL = cid(1);
const PUSD = cid(2);
const ACCOUNT = cid(3);
const POLICY = cid(4);
const XLM = cid(5);
const FEE = Keypair.random().publicKey();
const st = {
  contracts: { pool: POOL, guard: cid(6), rescue_delegate: cid(7), oz_policy: POLICY },
  assets: { xlm: { code: "XLM", sac: XLM }, pusd: { code: "PUSD", sac: PUSD, issuer: Keypair.random().publicKey() } },
  wasm: {},
} as unknown as Deployment;
const oz: OzPolicy = { policy: POLICY, guard: cid(6), rescue_delegate: cid(7), accountWasm: "aa".repeat(32), release: "v0.8.0" };

function inv(contract: string, fn: string, subs: xdr.SorobanAuthorizedInvocation[] = [], args: xdr.ScVal[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
    subInvocations: subs,
  });
}
function entry(addr: string, root: xdr.SorobanAuthorizedInvocation, nonce = 7n): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: new Address(addr).toScAddress(), nonce: nonce as never, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: root,
  });
}

test("a passkey's signer is External(the kit's WebAuthn verifier, public key ++ credential id), and reads back to the same XDR", () => {
  const pub = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]);
  const credentialId = Buffer.alloc(32, 3).toString("base64url");
  const s = passkeySigner(pub, credentialId);
  const [tag, verifier, keyData] = scValToNative(s) as [string, string, Uint8Array];
  assert.equal(tag, "External");
  assert.equal(verifier, PASSKEY_KIT.verifier);
  assert.deepEqual(Buffer.from(keyData), Buffer.concat([pub, Buffer.alloc(32, 3)]));
  // readOzStatus matches the owner rule by this XDR, rebuilt from what get_context_rule returns
  assert.equal(ozExternal(verifier, keyData).toXDR("base64"), s.toXDR("base64"));
});

test("fromBase64Url decodes a credential id as Node's base64url does, unpadded and with - and _", () => {
  for (const n of [1, 2, 3, 16, 31, 32, 64]) {
    const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 251 + 0xfb) & 0xff));
    const id = b.toString("base64url");
    assert.deepEqual(Buffer.from(fromBase64Url(id)), b, id);
  }
  assert.ok(/[-_]/.test(Buffer.from([0xfb, 0xff, 0xbf]).toString("base64url")));
});

test("ozPasskeyPlan gives the account's entries to the passkey, from an owner path or an OZ owner signer, and leaves other plans alone", () => {
  const signer: CustomSigner = async (e) => e;
  const open = ozPasskeyPlan(openPlan(st, FEE, ACCOUNT, 100n, 10n, 15_000_000n), ACCOUNT, signer);
  assert.equal(open.build.kind, "soroban");
  if (open.build.kind !== "soroban") return;
  assert.equal(open.build.owners, undefined, "the Parachute owner path is gone");
  assert.equal(open.build.custom?.[ACCOUNT], signer);
  const rule = ozPasskeyPlan(ozRulePlan(st, oz, FEE, ACCOUNT, 0, "pool", 1, 2, Networks.TESTNET), ACCOUNT, signer);
  assert.equal(rule.build.kind === "soroban" && rule.build.custom?.[ACCOUNT], signer, "the wallet's OZ owner signer is replaced");
  const pause = ozPasskeyPlan(ozPausePlan(oz, FEE, ACCOUNT, 0, true, Networks.TESTNET), ACCOUNT, signer);
  assert.equal(pause.build.kind === "soroban" && pause.build.custom?.[ACCOUNT], signer);
  const trust = trustlinePlan(st);
  assert.equal(ozPasskeyPlan(trust, ACCOUNT, signer), trust, "a classic plan needs no passkey");
  const other = ozPasskeyPlan(openPlan(st, FEE, cid(9), 100n, 10n, 15_000_000n), ACCOUNT, signer);
  assert.equal(other.build.kind === "soroban" && other.build.custom?.[ACCOUNT], undefined, "a plan for another account is not touched");
});

/** A kit that records what it was asked to sign, and signs nothing. */
function fakeKit() {
  const calls: { how: string; ruleIds: number[]; expiration?: number }[] = [];
  const kit = {
    async signAuthEntry(e: xdr.SorobanAuthorizationEntry, o: { contextRuleIds: number[]; expiration?: number }) {
      calls.push({ how: "signAuthEntry", ruleIds: o.contextRuleIds, expiration: o.expiration });
      return e;
    },
    async signAdmin(at: { built: unknown }, o: { expiration?: number; resolveContextRuleIds: () => number[] }) {
      calls.push({ how: "signAdmin", ruleIds: o.resolveContextRuleIds(), expiration: o.expiration });
      return at;
    },
  };
  return { kit: kit as unknown as SmartAccountKit, calls };
}

test("the passkey signer signs a call to another contract through kit.signAuthEntry, the owner's rule for every context", async () => {
  const { kit, calls } = fakeKit();
  const sign = ozPasskeySigner(kit, { account: ACCOUNT, ruleId: 0, source: FEE, rpcUrl: "http://unused", passphrase: Networks.TESTNET });
  const e = entry(ACCOUNT, inv(POOL, "submit", [inv(PUSD, "transfer")]));
  const out = await sign(e, 1234);
  assert.equal(out, e);
  assert.deepEqual(calls, [{ how: "signAuthEntry", ruleIds: [0, 0], expiration: 1234 }]);
});

test("the passkey signer sends the account's own rule changes through the kit's admin path, and refuses a different call back", async () => {
  const { kit, calls } = fakeKit();
  const sign = ozPasskeySigner(kit, { account: ACCOUNT, ruleId: 0, source: FEE, rpcUrl: "http://unused", passphrase: Networks.TESTNET });
  const root = inv(ACCOUNT, "add_context_rule", [], [xdr.ScVal.scvSymbol("x")]);
  const AT = contract.AssembledTransaction as unknown as { build: (o: unknown) => Promise<unknown> };
  const build = AT.build;
  let built: { method?: string; contractId?: string; publicKey?: string } = {};
  let signedRoot = root;
  AT.build = async (o: unknown) => {
    built = o as typeof built;
    return { built: { operations: [{ auth: [entry(ACCOUNT, signedRoot, 99n)] }] } };
  };
  try {
    const out = (await sign(entry(ACCOUNT, root), 1234)) as xdr.SorobanAuthorizationEntry;
    assert.deepEqual(calls, [{ how: "signAdmin", ruleIds: [0], expiration: 1234 }]);
    assert.equal(built.method, "add_context_rule");
    assert.equal(built.contractId, ACCOUNT);
    assert.equal(built.publicKey, FEE, "the fee key is the AssembledTransaction's source");
    assert.equal(out.rootInvocation.toXDR("base64"), root.toXDR("base64"));
    signedRoot = inv(ACCOUNT, "add_context_rule", [], [xdr.ScVal.scvSymbol("y")]);
    await assert.rejects(sign(entry(ACCOUNT, root), 1234), /a different call than the one read back/);
  } finally {
    AT.build = build;
  }
});

test("sameHostFunction: the same call with other auth is the same; other arguments are not", () => {
  const src = new Account(FEE, "1");
  const tx = (args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[] = []) => {
    const op = Operation.invokeContractFunction({ contract: POOL, function: "submit", args, auth });
    return new TransactionBuilder(src, { fee: "100", networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(30).build();
  };
  const a = [xdr.ScVal.scvU32(1)];
  assert.equal(sameHostFunction(tx(a), tx(a, [entry(ACCOUNT, inv(POOL, "submit"))])), true);
  assert.equal(sameHostFunction(tx(a), tx([xdr.ScVal.scvU32(2)])), false);
});
