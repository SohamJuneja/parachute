// npm test: OpenZeppelin smart-account helpers (oz.ts) and the policy's error names (no network).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Address, Keypair, Networks, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { describeError, ErrorNamer } from "./errors.ts";
import { SimFailed } from "./chain.ts";
import { ozAuthPayload, ozCallContract, ozContexts, ozDelegated, ozDigestPreimage, ozKeeperEntry, ozOwnerEntries, ozRescueAuth, ozRescueRuleIds } from "./oz.ts";

const cid = (b: number) => StrKey.encodeContract(Buffer.alloc(32, b));
const POOL = cid(1);
const USDC = cid(2);
const ACCOUNT = cid(3);
const KEEPER = Keypair.random().publicKey();

function inv(contract: string, fn: string, subs: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: [] }),
    ),
    subInvocations: subs,
  });
}
function entry(addr: string, root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: new Address(addr).toScAddress(), nonce: 7n as never, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: root,
  });
}
// deno-lint-ignore no-explicit-any
const sig = (e: xdr.SorobanAuthorizationEntry) => scValToNative((e.credentials as any).value.signature);

test("OZ ScVals have the contracttype shapes of OZ v0.8.0", () => {
  assert.deepEqual(scValToNative(ozDelegated(KEEPER)), ["Delegated", KEEPER]);
  assert.deepEqual(scValToNative(ozCallContract(POOL)), ["CallContract", POOL]);
  const p = ozAuthPayload([ozDelegated(KEEPER)], [0, 2]);
  // a struct is a map keyed by field-name symbols, in sorted order
  assert.deepEqual(Object.keys(scValToNative(p)), ["context_rule_ids", "signers"]);
  assert.deepEqual(Object.values(scValToNative(p).signers), [new Uint8Array(0)].map((b) => Buffer.from(b)));
  const native = scValToNative(ozAuthPayload([], [1, 2]));
  assert.deepEqual(native.context_rule_ids, [1, 2]);
  const pre = scValToNative(ozDigestPreimage(ACCOUNT, new Uint8Array(32).fill(9), [0]));
  assert.equal(pre.account, ACCOUNT);
  assert.deepEqual(pre.context_rule_ids, [0]);
  assert.equal(Buffer.from(pre.signature_payload).toString("hex"), "09".repeat(32));
});

test("rule ids follow the contexts depth first: [pool, debt] for the repay, [debt] for the fee", async () => {
  const repay = entry(ACCOUNT, inv(POOL, "submit", [inv(USDC, "transfer")]));
  const fee = entry(ACCOUNT, inv(USDC, "transfer"));
  assert.deepEqual(ozContexts(repay.rootInvocation), [POOL, USDC]);
  const rules = { pool: 4, debt: 2 };
  assert.deepEqual(ozRescueRuleIds(repay, rules, POOL), [4, 2]);
  assert.deepEqual(ozRescueRuleIds(fee, rules, POOL), [2]);
  const source = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: inv(cid(9), "rescue") });
  const auth = await ozRescueAuth([source, repay, fee], { account: ACCOUNT, rules, pool: POOL, validUntil: 100, passphrase: Networks.TESTNET, fee: 1n });
  assert.equal(auth[0], source);
  assert.deepEqual(sig(auth[1]!), { context_rule_ids: [4, 2], signers: {} });
  assert.deepEqual(sig(auth[2]!), { context_rule_ids: [2], signers: {} });
  // deno-lint-ignore no-explicit-any
  assert.equal((auth[1]!.credentials as any).value.signatureExpirationLedger, 100);
  await assert.rejects(ozRescueAuth([repay], { account: ACCOUNT, rules, pool: POOL, validUntil: 100, passphrase: Networks.TESTNET, fee: 1n }), /expected 2 account entries/);
  await assert.rejects(ozRescueAuth([repay, entry(cid(8), inv(USDC, "transfer"))], { account: ACCOUNT, rules, pool: POOL, validUntil: 100, passphrase: Networks.TESTNET, fee: 0n }), /other addresses/);
  assert.deepEqual(sig(await ozKeeperEntry(fee, [2], 50, Networks.TESTNET)), { context_rule_ids: [2], signers: {} });
});

test("the owner path signs with Delegated(owner) and adds the owner's __check_auth entry", async () => {
  const owner = Keypair.random().publicKey();
  const [acct, own] = await ozOwnerEntries(entry(ACCOUNT, inv(USDC, "transfer")), { account: ACCOUNT, owner, ruleIds: [0], validUntil: 77, passphrase: Networks.TESTNET });
  const s = sig(acct!);
  assert.deepEqual(s.context_rule_ids, [0]);
  // deno-lint-ignore no-explicit-any
  assert.equal((own!.credentials as any).type, "sorobanCredentialsSourceAccount");
  // deno-lint-ignore no-explicit-any
  const f = (own!.rootInvocation as any).function.value;
  assert.equal(f.functionName.toString(), "__check_auth");
  const pre = scValToNative(f.args[0]);
  assert.equal(pre.account, ACCOUNT);
  assert.deepEqual(pre.context_rule_ids, [0]);
  assert.equal(pre.signature_payload.length, 32);
});

test("the policy's error table matches contracts/oz/policy/src/lib.rs, and OZ's codes are named", () => {
  const src = readFileSync(new URL("../../../contracts/oz/policy/src/lib.rs", import.meta.url), "utf8");
  const body = /pub enum PolicyError \{([\s\S]*?)\n\}/.exec(src)![1]!;
  const rust = [...body.matchAll(/^\s*(\w+) = (\d+),/gm)].map((m) => [Number(m[2]), m[1]] as const);
  assert.equal(rust.length, 24);
  const policy = cid(5);
  const policy2 = cid(6);
  const namer = new ErrorNamer({ contracts: { oz_policy: policy }, users: {}, assets: {}, blendTestnetPool: { oz_policy: policy2 } } as never);
  for (const [code, name] of rust) {
    assert.equal(namer.name(policy, code).name, `PolicyError::${name}`);
    assert.equal(namer.name(policy2, code).name, `PolicyError::${name}`);
  }
  // any OZ account, even one the namer has never seen
  assert.equal(namer.name(cid(7), 3002).name, "SmartAccountError::UnvalidatedContext");
  assert.equal(namer.name(cid(7), 3016).name, "SmartAccountError::UnauthorizedSigner");
  const text = `HostError: Error(Contract, #722)\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${policy}, topics:[error, Error(Contract, #722)], data:"escalating error to panic"`;
  assert.match(describeError(new SimFailed(`rescue@CAAAAA: simulation failed\n${text}`, text, []), namer), /PolicyError::Paused/);
});
