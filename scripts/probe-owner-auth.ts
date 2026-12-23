// npm run probe:owner-auth
//
// Proves the owner path of contracts/account on testnet with a real G owner
// (the account's owner is an Address; __check_auth calls
// owner.require_auth_for_args((payload,))). Fresh throwaway keys each run:
//
// 1. the owner deploys an account (owner = its G address, rescue delegate set)
// 2. set_paused(true), owner is the tx source: its entry for
//    account.__check_auth(payload) uses source-account credentials, so one
//    transaction signature authorizes everything (what a wallet's
//    signTransaction gives)
// 3. set_paused(false), a different key is the tx source and fee payer: the
//    owner's entry has address credentials, signed over the preimage bound to
//    the owner's own G address (what a wallet's signAuthEntry gives)
// 4. negatives, all in enforce-mode simulation: no owner entry; the owner entry
//    signed by another key; the owner entry for another payload
//
// Every transaction link is printed.

import { Address, authorizeEntry, Contract, Keypair, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { checkAuthInvocation, ownerAuthEntries, prepareOp } from "../packages/core/src/index.ts";
import { chain, explain, loadState, sendAndPoll, server, sha256, sv, txLink } from "./lib/net.ts";

const say = (m: string) => console.log(m);

async function expectEnforceFailure(label: string, source: Keypair, op: xdr.Operation, auth: xdr.SorobanAuthorizationEntry[]): Promise<void> {
  const acct = await server.getAccount(source.publicKey());
  const func = (op as unknown as { body: { value: { hostFunction: xdr.HostFunction } } }).body.value.hostFunction;
  const tx = new TransactionBuilder(acct, { fee: "1000000", networkPassphrase: chain.passphrase })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, "enforce");
  if (!rpc.Api.isSimulationError(sim)) throw new Error(`${label}: expected the enforce-mode simulation to fail, it passed`);
  const first = sim.error.split("\n").find((l) => l.trim()) ?? sim.error;
  say(`  refused as expected (${label}): ${first.trim().slice(0, 160)}`);
}

async function main(): Promise<void> {
  const st = loadState();
  if (!st) throw new Error("no deployments/testnet.json");
  const owner = Keypair.random();
  const payer = Keypair.random();
  const stranger = Keypair.random();
  say(`owner ${owner.publicKey()}\npayer ${payer.publicKey()}`);
  await Promise.all([owner, payer].map((k) => server.fundAddress(k.publicKey())));

  // 1. deploy
  const salt = sha256(`parachute/probe-owner-auth/${Date.now()}`);
  const deployOp = Operation.createCustomContract({
    address: new Address(owner.publicKey()),
    wasmHash: Buffer.from(st.wasm.account!, "hex"),
    salt,
    constructorArgs: [sv.addr(owner.publicKey()), sv.addr(st.contracts.rescue_delegate!)],
  });
  const dtx = await prepareOp(chain, owner.publicKey(), deployOp, "deploy account");
  dtx.sign(owner);
  const d = await sendAndPoll(dtx, "deploy account");
  const account = Address.fromScVal(d.ret!).toString();
  say(`1. deployed ${account} (wasm ${st.wasm.account!.slice(0, 8)}): ${txLink(d.hash)}`);

  const read = async (fn: string) => {
    const a = await server.getAccount(payer.publicKey());
    const tx = new TransactionBuilder(a, { fee: "100", networkPassphrase: chain.passphrase }).addOperation(new Contract(account).call(fn)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`read ${fn} failed`);
    return scValToNative(sim.result!.retval);
  };
  say(`   owner() = ${await read("owner")}, paused() = ${await read("paused")}`);

  // 2. owner is the tx source: source-account credentials for the owner entry.
  const pause = new Contract(account).call("set_paused", sv.bool(true));
  const p = await prepareOp(chain, owner.publicKey(), pause, "set_paused(true)", { owners: { [account]: owner.publicKey() } });
  const pAuth = (p.operations[0] as unknown as { auth: xdr.SorobanAuthorizationEntry[] }).auth;
  say(`2. set_paused(true) auth entries: ${pAuth.map((e) => e.credentials.type).join(", ")}`);
  p.sign(owner);
  const ps = await sendAndPoll(p, "set_paused(true)");
  say(`   landed, one signature (the owner's tx signature): ${txLink(ps.hash)}  paused() = ${await read("paused")}`);

  // 3. another key pays; the owner signs its own address-bound entry.
  const resume = new Contract(account).call("set_paused", sv.bool(false));
  const r = await prepareOp(chain, payer.publicKey(), resume, "set_paused(false)", { owners: { [account]: owner.publicKey() }, keys: [owner] });
  const rAuth = (r.operations[0] as unknown as { auth: xdr.SorobanAuthorizationEntry[] }).auth;
  say(`3. set_paused(false) auth entries: ${rAuth.map((e) => e.credentials.type).join(", ")} (tx source: payer)`);
  r.sign(payer);
  const rs = await sendAndPoll(r, "set_paused(false)");
  say(`   landed, owner entry signed over its own G-bound preimage: ${txLink(rs.hash)}  paused() = ${await read("paused")}`);

  // 4. negatives (enforce-mode simulation, nothing submitted)
  say("4. negatives");
  const op = new Contract(account).call("set_paused", sv.bool(true));
  const simAcct = await server.getAccount(payer.publicKey());
  const recTx = new TransactionBuilder(simAcct, { fee: "100", networkPassphrase: chain.passphrase }).addOperation(op).setTimeout(60).build();
  const rec = await server.simulateTransaction(recTx);
  if (!rpc.Api.isSimulationSuccess(rec)) throw new Error("record simulation failed");
  const entry = rec.result!.auth[0]!;
  const until = rec.latestLedger + 60;
  const good = await ownerAuthEntries(chain, entry, owner.publicKey(), payer.publicKey(), until, (u) => authorizeEntry(u, owner, until, chain.passphrase));

  await expectEnforceFailure("account entry, no owner entry", payer, op, [good.account]);

  // The stranger signs the owner's entry: the host checks the signature against the owner's G account.
  const bad = await ownerAuthEntries(chain, entry, owner.publicKey(), payer.publicKey(), until, (u) => authorizeEntry(u, stranger, until, chain.passphrase));
  await expectEnforceFailure("owner entry signed by another key", payer, op, [bad.account, bad.owner]);

  const otherPayload = sha256("not this entry's payload");
  const wrongRoot = new xdr.SorobanAuthorizationEntry({ credentials: good.owner.credentials, rootInvocation: checkAuthInvocation(account, otherPayload) });
  const wrongSigned = await authorizeEntry(wrongRoot, owner, until, chain.passphrase);
  await expectEnforceFailure("owner entry for another payload", payer, op, [good.account, wrongSigned]);
  say("done");
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
