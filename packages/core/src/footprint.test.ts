// npm test: the footprint every migrate transaction and every keeper rescue is
// assembled with (no network).
// Blend's emission entries must be read-write even where simulation only read
// them (chain.ts withReadWrite; TestnetV2 tx 5c76dd85 failed on EmisData(6)).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Address, Keypair, Networks, Operation, rpc, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { FEE_PER_10K_INSTRUCTIONS, RW_BYTES_PER_KEY, RW_FEE_PER_KEY, withFeeMargin, withReadWrite } from "./chain.ts";
import { poolEmissionKeys } from "./migrate.ts";
import { assembleRescue, RESCUE_CPU_MARGIN_PCT } from "./rescuer.ts";
import type { Deployment } from "./deployment.ts";

const pool = Address.contract(Buffer.alloc(32, 1)).toString();
const other = Address.contract(Buffer.alloc(32, 2)).toString();
const user = Keypair.random().publicKey();
const key = (c: string, sym: string, arg: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(c).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(sym), arg]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
const userReserve = xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("reserve_id"), val: xdr.ScVal.scvU32(3) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("user"), val: new Address(user).toScVal() }),
]);
const emis = key(pool, "EmisData", xdr.ScVal.scvU32(6));
const userEmis = key(pool, "UserEmis", userReserve);
const resConfig = key(pool, "ResConfig", new Address(other).toScVal());
const elsewhere = key(other, "EmisData", xdr.ScVal.scvU32(6));
const positions = key(pool, "Positions", new Address(user).toScVal());

const b64 = (k: xdr.LedgerKey) => k.toXDR("base64");
type Wire = { v1: { tx: { ext: { sorobanData: { resourceFee: bigint; resources: { instructions: number; writeBytes: number; footprint: { readOnly: xdr.LedgerKey[]; readWrite: xdr.LedgerKey[] } } } } } } };

test("a migrate transaction declares the pool's EmisData and UserEmis read-write, and pays for them", () => {
  const st = { contracts: { pool } } as unknown as Deployment;
  const data = new SorobanDataBuilder().setFootprint([emis, userEmis, resConfig, elsewhere], [positions]).setResources(5_000_000, 4_000, 2_000).setResourceFee(50_000);
  const sim = { id: "1", latestLedger: 1, events: [], _parsed: true, transactionData: data, minResourceFee: "50000", result: { auth: [], retval: xdr.ScVal.scvVoid() } } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
  assert.equal(withReadWrite(sim, poolEmissionKeys(st)), 2);
  const tx = new TransactionBuilder(new Account(user, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: pool, function: "submit", args: [] }))
    .setTimeout(30)
    .build();
  const assembled = rpc.assembleTransaction(tx, withFeeMargin(sim)).build();
  // the footprint as it goes on the wire
  const env = assembled.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: { resourceFee: bigint; resources: { instructions: number; writeBytes: number; footprint: { readOnly: xdr.LedgerKey[]; readWrite: xdr.LedgerKey[] } } } } } } };
  const sd = env.v1.tx.ext.sorobanData;
  const rw = sd.resources.footprint.readWrite.map(b64);
  const ro = sd.resources.footprint.readOnly.map(b64);
  assert.deepEqual(new Set(rw), new Set([positions, emis, userEmis].map(b64)));
  assert.deepEqual(new Set(ro), new Set([resConfig, elsewhere].map(b64)), "other pool keys and another contract's EmisData stay read-only");
  assert.equal(sd.resources.writeBytes, 2_000 + 2 * RW_BYTES_PER_KEY);
  const fee = 50_000n + 2n * RW_FEE_PER_KEY;
  assert.equal(BigInt(sd.resourceFee), fee + (fee * 20n + 99n) / 100n, "the moved keys' write fee is in the resource fee, under the 20% margin");
  assert.ok(BigInt(assembled.fee) >= BigInt(sd.resourceFee));
});

test("nothing moves when no key matches", () => {
  const data = new SorobanDataBuilder().setFootprint([resConfig], []).setResources(1, 1, 1).setResourceFee(10);
  const sim = { transactionData: data, minResourceFee: "10" } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
  assert.equal(withReadWrite(sim, [{ contract: pool, symbols: ["EmisData"] }]), 0);
  assert.equal(sim.minResourceFee, "10");
});

test("a keeper rescue declares the pool's EmisData and UserEmis read-write, and pays for them", () => {
  const guard = Address.contract(Buffer.alloc(32, 3)).toString();
  const account = Address.contract(Buffer.alloc(32, 4)).toString();
  const guardCfg = key(guard, "Account", new Address(account).toScVal());
  // what an enforce-mode simulation of guard.rescue returns on a pool whose emissions another submit just updated
  const data = new SorobanDataBuilder().setFootprint([emis, userEmis, resConfig, elsewhere, guardCfg], [positions]).setResources(16_000_000, 40_000, 6_000).setResourceFee(300_000);
  const sim = { id: "1", latestLedger: 1, events: [], _parsed: true, transactionData: data, minResourceFee: "300000", result: { auth: [], retval: xdr.ScVal.scvVoid() } } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
  const keeper = Keypair.random().publicKey();
  const tx = new TransactionBuilder(new Account(keeper, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: guard, function: "rescue", args: [new Address(account).toScVal(), new Address(keeper).toScVal()] }))
    .setTimeout(30)
    .build();
  const { ready, moved, cpuAdded } = assembleRescue(tx, sim, pool);
  assert.equal(moved, 2);
  assert.equal(RESCUE_CPU_MARGIN_PCT, 3);
  assert.equal(cpuAdded, 480_000, "3% of 16M: the emission update a zero-elapsed simulation skips is about 290,000");
  const fee = 300_000n + 2n * RW_FEE_PER_KEY + 48n * FEE_PER_10K_INSTRUCTIONS;
  assert.equal(sim.minResourceFee, String(fee), "the keeper's fee check (estimatedNetworkFee) sees the write fee and the added instructions");
  const sd = (ready.toEnvelope() as unknown as Wire).v1.tx.ext.sorobanData;
  assert.equal(sd.resources.instructions, 16_480_000);
  assert.deepEqual(new Set(sd.resources.footprint.readWrite.map(b64)), new Set([positions, emis, userEmis].map(b64)));
  assert.deepEqual(new Set(sd.resources.footprint.readOnly.map(b64)), new Set([resConfig, elsewhere, guardCfg].map(b64)), "the guard's own keys and other pools' emissions stay read-only");
  assert.equal(sd.resources.writeBytes, 6_000 + 2 * RW_BYTES_PER_KEY);
  assert.equal(BigInt(sd.resourceFee), fee + (fee * 20n + 99n) / 100n);
  assert.ok(BigInt(ready.fee) >= BigInt(sd.resourceFee));
});

test("a rescue on a pool with no emission keys in its footprint keeps its footprint", () => {
  const data = new SorobanDataBuilder().setFootprint([resConfig], [positions]).setResources(1_000, 100, 100).setResourceFee(1_000);
  const sim = { id: "1", latestLedger: 1, events: [], _parsed: true, transactionData: data, minResourceFee: "1000", result: { auth: [], retval: xdr.ScVal.scvVoid() } } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
  const tx = new TransactionBuilder(new Account(user, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: pool, function: "submit", args: [] }))
    .setTimeout(30)
    .build();
  const { ready, moved, cpuAdded } = assembleRescue(tx, sim, pool);
  assert.equal(moved, 0);
  assert.equal(cpuAdded, 30);
  assert.equal(sim.minResourceFee, String(1_000n + FEE_PER_10K_INSTRUCTIONS), "only the instruction margin");
  assert.deepEqual((ready.toEnvelope() as unknown as Wire).v1.tx.ext.sorobanData.resources.footprint.readWrite.map(b64), [b64(positions)]);
});
