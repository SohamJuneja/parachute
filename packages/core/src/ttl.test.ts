import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import type { Chain } from "./chain.ts";
import { poolViews, ttlDependencies } from "./keeper-run.ts";
import { codeKey, dependencyEntries, instanceKey, readTtls, registrationKey } from "./ttl.ts";

const cid = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const GUARD = cid(1);
const ACCOUNT = cid(2);
const DELEGATE = cid(3);
const HASH = "ab".repeat(32);

const instanceEntry = (contract: string, wasmHex: string | null) =>
  xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: wasmHex ? xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHex, "hex")) : xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage: null,
        }),
      ),
    }),
  );

/** A Chain whose RPC answers getLedgerEntries from `store` (key base64 -> entry). */
function fakeChain(latestLedger: number, store: Map<string, { val: xdr.LedgerEntryData; liveUntil?: number }>): Chain {
  const server = {
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const entries = keys.flatMap((key) => {
        const e = store.get(key.toXDR("base64"));
        return e ? [{ key, val: e.val, liveUntilLedgerSeq: e.liveUntil }] : [];
      });
      return { latestLedger, entries };
    },
  };
  return { server, passphrase: "test", explorer: "", log: () => {}, print: () => {}, warn: () => {} } as unknown as Chain;
}

test("readTtls tells live, archived and missing entries apart", async () => {
  const store = new Map([
    [instanceKey(GUARD).toXDR("base64"), { val: instanceEntry(GUARD, HASH), liveUntil: 2_000 }],
    [instanceKey(ACCOUNT).toXDR("base64"), { val: instanceEntry(ACCOUNT, HASH), liveUntil: 999 }],
    // getLedgerEntries: liveUntilLedgerSeq "May be zero if the entry is no longer live".
    [instanceKey(DELEGATE).toXDR("base64"), { val: instanceEntry(DELEGATE, HASH), liveUntil: 0 }],
  ]);
  const r = await readTtls(fakeChain(1_000, store), [
    { label: "guard", key: instanceKey(GUARD) },
    { label: "account", key: instanceKey(ACCOUNT) },
    { label: "delegate", key: instanceKey(DELEGATE) },
    { label: "registration", key: registrationKey(GUARD, ACCOUNT) },
  ]);
  assert.equal(r.latestLedger, 1_000);
  assert.deepEqual(
    r.rows.map((x) => [x.label, x.state]),
    [
      ["guard", "live"],
      ["account", "archived"],
      ["delegate", "archived"],
      ["registration", "missing"],
    ],
  );
});

test("dependencyEntries adds each Wasm code entry once and no code for a SAC", async () => {
  const sac = cid(9);
  const store = new Map([
    [instanceKey(GUARD).toXDR("base64"), { val: instanceEntry(GUARD, HASH), liveUntil: 5_000 }],
    [instanceKey(DELEGATE).toXDR("base64"), { val: instanceEntry(DELEGATE, "cd".repeat(32)), liveUntil: 5_000 }],
    [instanceKey(ACCOUNT).toXDR("base64"), { val: instanceEntry(ACCOUNT, "ef".repeat(32)), liveUntil: 5_000 }],
    [instanceKey(sac).toXDR("base64"), { val: instanceEntry(sac, null), liveUntil: 5_000 }],
  ]);
  const entries = await dependencyEntries(fakeChain(1_000, store), {
    contracts: [
      { label: "guard", id: GUARD },
      { label: "guard again", id: GUARD },
      { label: "delegate", id: DELEGATE },
      { label: "PUSD SAC", id: sac },
    ],
    registrations: [{ guard: GUARD, account: ACCOUNT }],
    accountWasm: "ef".repeat(32),
  });
  const keys = entries.map((e) => e.key.toXDR("base64"));
  assert.equal(new Set(keys).size, keys.length, "no key twice");
  assert.deepEqual(
    entries.map((e) => e.label),
    [
      "guard instance",
      "delegate instance",
      "PUSD SAC instance",
      `code ${HASH.slice(0, 8)} (guard)`,
      "code cdcdcdcd (delegate)",
      "code efefefef (account)",
      `account ${ACCOUNT.slice(0, 8)} instance`,
      `registration ${ACCOUNT.slice(0, 8)} @ guard ${GUARD.slice(0, 8)}`,
    ],
  );
  assert.ok(keys.includes(codeKey(HASH).toXDR("base64")));
  assert.ok(keys.includes(registrationKey(GUARD, ACCOUNT).toXDR("base64")));
});

test("ttlDependencies covers both pools' contracts and every watched registration", () => {
  const g = Keypair.random().publicKey();
  const st = {
    network: { rpc: "", passphrase: "" },
    runId: "x",
    accounts: { admin: g },
    assets: { xlm: { code: "native", sac: cid(10) }, pusd: { code: "PUSD", issuer: g, sac: cid(11) }, pblnd: { code: "PBLND", issuer: g, sac: cid(12) } },
    wasm: { account: "ef".repeat(32) },
    deployedWasm: {},
    contracts: { guard: GUARD, rescue_delegate: DELEGATE, pool: cid(13), demo_oracle: cid(14), backstop: cid(15) },
    blendTestnetPool: { pool: cid(20), oracle: cid(21), assets: { XLM: cid(10), USDC: cid(22) }, usdcIssuer: g, guard: cid(23), rescue_delegate: cid(24) },
    users: {},
    txs: {},
    done: {},
  };
  const views = poolViews(st as never);
  const state = (accounts: string[]) => ({ accounts: Object.fromEntries(accounts.map((a) => [a, {}])) }) as never;
  const d = ttlDependencies([
    { view: views[0]!, state: state([ACCOUNT]) },
    { view: views[1]!, state: state([cid(30)]) },
  ]);
  const ids = new Set(d.contracts.map((c) => c.id));
  for (const id of [GUARD, DELEGATE, cid(13), cid(14), cid(15), cid(10), cid(11), cid(12), cid(20), cid(21), cid(22), cid(23), cid(24)]) assert.ok(ids.has(id), id);
  assert.equal(d.accountWasm, "ef".repeat(32));
  assert.deepEqual(d.registrations, [
    { guard: GUARD, account: ACCOUNT },
    { guard: cid(23), account: cid(30) },
  ]);
});
