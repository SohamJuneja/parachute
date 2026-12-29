// The owner path of an OpenZeppelin smart account (contracts/oz/account, the v0.8.0 multisig
// example), for scripts that set one up: simulate in recording mode, give each of the account's
// entries the owner's AuthPayload through the Default rule (core oz.ts ozOwnerEntries), simulate
// again in enforce mode, assemble, sign with the owner (the transaction's source) and send.
// The same steps as scripts/drill-oz.ts prepareOz, owner side only.

import { Account, BASE_FEE, type Keypair, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import { chain } from "./net.ts";

// deno-lint-ignore no-explicit-any
type X = any;

export async function sendAsOwner(
  owner: Keypair,
  op: xdr.Operation,
  label: string,
  account: string,
  o: { readWrite?: core.ReadWriteRule[]; cpuMarginPct?: number } = {},
): Promise<core.Sent> {
  const me = owner.publicKey();
  const seq = (await chain.server.getAccount(me)).sequenceNumber();
  const build = (x: xdr.Operation) => new TransactionBuilder(new Account(me, seq), { fee: BASE_FEE, networkPassphrase: chain.passphrase }).addOperation(x).setTimeout(120).build();
  const sim = await chain.server.simulateTransaction(build(op), undefined, "record");
  if (!rpc.Api.isSimulationSuccess(sim) || rpc.Api.isSimulationRestore(sim)) {
    const err = (sim as rpc.Api.SimulateTransactionErrorResponse).error ?? "needs a restore";
    throw new core.SimFailed(`${label}: record simulation failed\n${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  }
  const validUntil = sim.latestLedger + 60;
  const auth: xdr.SorobanAuthorizationEntry[] = [];
  for (const e of sim.result?.auth ?? []) {
    if ((e.credentials as X).type === "sorobanCredentialsSourceAccount") auth.push(e);
    else auth.push(...(await core.ozOwnerEntries(e, { account, owner: me, ruleIds: core.ozContexts(e.rootInvocation).map(() => core.OZ_DEFAULT_RULE), validUntil, passphrase: chain.passphrase })));
  }
  const func = (build(op).operations[0] as unknown as { func: xdr.HostFunction }).func;
  const tx = build(Operation.invokeHostFunction({ func, auth }));
  const sim2 = await chain.server.simulateTransaction(tx, undefined, "enforce");
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    const err = (sim2 as rpc.Api.SimulateTransactionErrorResponse).error;
    throw new core.SimFailed(`${label}: enforce simulation failed\n${err}`, err, (sim2 as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  }
  if (o.cpuMarginPct) core.withCpuMargin(sim2, o.cpuMarginPct);
  if (o.readWrite) core.withReadWrite(sim2, o.readWrite);
  const t = rpc.assembleTransaction(tx, core.withFeeMargin(sim2)).build();
  t.sign(owner);
  return core.sendAndPoll(chain, t, label);
}
