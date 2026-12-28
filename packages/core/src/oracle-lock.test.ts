// npm test: waitForFreeOracle against a stub RPC that answers lock_status from a script, and utilizationOf.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Keypair, nativeToScVal, Networks, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { type Chain, RpcFailure } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { cid } from "./fake-chain.ts";
import { utilizationOf } from "./market.ts";
import { type LockWait, waitForFreeOracle } from "./oracle-lock.ts";

const me = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const st = { contracts: { demo_oracle: cid(7) } } as unknown as Deployment;
const lockOf = (holder: string, expires: number): xdr.ScVal =>
  nativeToScVal({ expires_ledger: expires, holder, since: expires - 40, ttl: 40 }, { type: { expires_ledger: ["symbol", "u32"], holder: ["symbol", "address"], since: ["symbol", "u32"], ttl: ["symbol", "u32"] } });
const FREE = xdr.ScVal.scvVoid();

/** lock_status answers in order, the last one repeating; an Error is thrown instead. */
function stub(answers: (xdr.ScVal | Error)[], latest = 1_000): { c: Chain; polls: () => number } {
  let i = 0;
  const c = {
    passphrase: Networks.TESTNET,
    warn: () => undefined,
    server: {
      getAccount: async (a: string) => new Account(a, "1"),
      getLatestLedger: async () => ({ sequence: latest }),
      simulateTransaction: async () => {
        const a = answers[Math.min(i++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
        return { id: "1", latestLedger: latest, events: [], _parsed: true, transactionData: new SorobanDataBuilder(), minResourceFee: "0", result: { auth: [], retval: a } };
      },
    },
  } as unknown as Chain;
  return { c, polls: () => i };
}

test("waitForFreeOracle returns at once on a free oracle or our own lock, and never sends", async () => {
  assert.equal(await waitForFreeOracle(stub([FREE]).c, st, me, { pollMs: 1 }), 0);
  assert.equal(await waitForFreeOracle(stub([lockOf(me, 1_030)]).c, st, me, { self: [me], pollMs: 1 }), 0);
});

test("waitForFreeOracle waits out another run's lock, reporting the seconds left", async () => {
  const s = stub([lockOf(other, 1_030), lockOf(other, 1_030), FREE]);
  const seen: LockWait[] = [];
  const waited = await waitForFreeOracle(s.c, st, me, { self: [me], pollMs: 1, onWait: (w) => seen.push(w) });
  assert.ok(waited > 0);
  assert.equal(s.polls(), 3);
  assert.deepEqual(seen.map((w) => [w.holder, w.secondsLeft]), [[other, 150], [other, 150]]);
});

test("waitForFreeOracle polls through transient RPC failures and rethrows the rest", async () => {
  const busy = new RpcFailure("simulateTransaction", "preflight queue full", { code: -32004, transient: true });
  assert.ok((await waitForFreeOracle(stub([busy, lockOf(other, 1_001), FREE]).c, st, me, { pollMs: 1 })) > 0);
  await assert.rejects(waitForFreeOracle(stub([new RpcFailure("simulateTransaction", "bad request", { code: -32602, transient: false })]).c, st, me, { pollMs: 1 }), RpcFailure);
});

test("utilizationOf matches Blend's reserve utilization: rounded up, 0 with no debt, capped at 1", () => {
  assert.equal(utilizationOf(100n, 0n), 0n);
  assert.equal(utilizationOf(3n, 1n), 3_333_334n);
  assert.equal(utilizationOf(100n, 100n), 10_000_000n);
  assert.equal(utilizationOf(100n, 150n), 10_000_000n);
  // the TestnetV2 USDC reserve read on 2026-12-28: 291,581.09 borrowed of 308,089.68 supplied
  assert.equal(utilizationOf(308_089_6790888n, 291_581_0924853n), 9_464_163n); // 94.64%, the drill log of that day
});
