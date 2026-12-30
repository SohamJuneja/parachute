// A Chain whose RPC is an in-memory ledger, for unit tests (not exported from
// index.ts). It answers getLedgerEntries, getAccount, simulateTransaction,
// sendTransaction and pollTransaction the way the code under test reads them
// (@stellar/stellar-sdk 17.4.0 property-style XDR: envelope.value.tx.ext.value
// is the transaction's SorobanTransactionData). An ExtendFootprintTTL that
// lands sets each read-only key's liveUntil to latestLedger + extendTo; a
// RestoreFootprint sets each read-write key's to latestLedger + minPersistentTtl.

import { Account, Address, SorobanDataBuilder, StrKey, type Transaction, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import type { Chain } from "./chain.ts";
import { instanceKey, registrationKey } from "./ttl.ts";

export const cid = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
export const MAX_ENTRY_TTL = 3_110_400;
export const MIN_PERSISTENT_TTL = 120_960;

export type FakeEntry = { val: unknown; liveUntil?: number };
export type Kind = "extend" | "restore" | "invoke";
export type SentTx = { hash: string; kind: Kind; keys: string[]; fee: bigint };
/** What a test can change: throw from simulate or send to fail one transaction, return a response to replace the default. */
export type Hooks = {
  /** Resource fee for a transaction touching `keys`, stroops (default 1,000,000 = 0.1 XLM). */
  resourceFee?: (kind: Kind, keys: string[], tx: Transaction) => bigint;
  simulate?: (kind: Kind, keys: string[], tx: Transaction) => unknown | undefined;
  send?: (kind: Kind, keys: string[], tx: Transaction) => void;
  /** The getTransaction answer for a sent transaction (default SUCCESS with no return value), e.g. a FAILED one. */
  poll?: (sent: SentTx, tx: Transaction) => unknown | undefined;
};

const keyB64 = (k: xdr.LedgerKey): string => k.toXDR("base64");

export const archivalKey = (): xdr.LedgerKey =>
  xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival as unknown as xdr.ConfigSettingId }));

export const instanceEntry = (contract: string, wasmHex: string | null): xdr.LedgerEntryData =>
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

export class FakeLedger {
  readonly store = new Map<string, FakeEntry>();
  readonly sent: SentTx[] = [];
  readonly logs: string[] = [];
  latestLedger: number;
  /** the latest ledger's close, unix seconds */
  closeTime = 1_800_000_000;
  hooks: Hooks;
  private seq = 1n;
  private readonly pending = new Map<string, SentTx>();
  private readonly txs = new Map<string, Transaction>();

  constructor(latestLedger: number, hooks: Hooks = {}) {
    this.latestLedger = latestLedger;
    this.hooks = hooks;
    this.store.set(keyB64(archivalKey()), {
      val: { configSetting: { stateArchivalSettings: { maxEntryTtl: MAX_ENTRY_TTL, minPersistentTtl: MIN_PERSISTENT_TTL, minTemporaryTtl: 720 } } },
    });
  }

  put(key: xdr.LedgerKey, val: unknown, liveUntil: number): void {
    this.store.set(keyB64(key), { val, liveUntil });
  }

  /** A contract instance running `wasmHex` (null: a SAC), live until `liveUntil`. */
  contract(id: string, wasmHex: string | null, liveUntil: number): void {
    this.put(instanceKey(id), instanceEntry(id, wasmHex), liveUntil);
  }

  /** A guard registration entry (the value is not read by the TTL code). */
  registration(guard: string, account: string, liveUntil: number): void {
    this.put(registrationKey(guard, account), xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(guard).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Account"), new Address(account).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvVoid(),
    })), liveUntil);
  }

  liveUntil(key: xdr.LedgerKey): number | undefined {
    return this.store.get(keyB64(key))?.liveUntil;
  }

  chain(): Chain {
    const self = this;
    const describe = (tx: Transaction): { kind: Kind; keys: string[] } => {
      const op = tx.operations[0]!;
      const env = tx.toEnvelope() as unknown as { value: { tx: { ext: { value?: { resources: { footprint: { readOnly: xdr.LedgerKey[]; readWrite: xdr.LedgerKey[] } } } } } } };
      const fp = env.value.tx.ext.value?.resources.footprint;
      if (op.type === "extendFootprintTtl") return { kind: "extend", keys: (fp?.readOnly ?? []).map(keyB64) };
      if (op.type === "restoreFootprint") return { kind: "restore", keys: (fp?.readWrite ?? []).map(keyB64) };
      return { kind: "invoke", keys: [] };
    };
    const server = {
      async getLedgerEntries(...keys: xdr.LedgerKey[]) {
        const entries = keys.flatMap((key) => {
          const e = self.store.get(keyB64(key));
          return e ? [{ key, val: e.val, liveUntilLedgerSeq: e.liveUntil }] : [];
        });
        return { latestLedger: self.latestLedger, entries };
      },
      async getLatestLedger() {
        return { sequence: self.latestLedger, closeTime: String(self.closeTime) };
      },
      async getAccount(g: string) {
        return new Account(g, (self.seq++).toString());
      },
      async simulateTransaction(tx: Transaction) {
        const { kind, keys } = describe(tx);
        const custom = self.hooks.simulate?.(kind, keys, tx);
        if (custom) return custom;
        const fee = self.hooks.resourceFee?.(kind, keys, tx) ?? 1_000_000n;
        const env = tx.toEnvelope() as unknown as { value: { tx: { ext: { value?: xdr.SorobanTransactionData } } } };
        const data = new SorobanDataBuilder(env.value.tx.ext.value ?? new SorobanDataBuilder().build()).setResourceFee(fee.toString());
        return { id: "1", latestLedger: self.latestLedger, events: [], _parsed: true, transactionData: data, minResourceFee: fee.toString() };
      },
      async sendTransaction(tx: Transaction) {
        const { kind, keys } = describe(tx);
        self.hooks.send?.(kind, keys, tx);
        const hash = Buffer.from(tx.hash()).toString("hex");
        const s: SentTx = { hash, kind, keys, fee: BigInt(tx.fee) };
        self.sent.push(s);
        self.pending.set(hash, s);
        self.txs.set(hash, tx);
        const op = tx.operations[0] as unknown as { extendTo?: number };
        for (const k of keys) {
          const e = self.store.get(k);
          if (!e) continue;
          if (kind === "extend") e.liveUntil = Math.max(e.liveUntil ?? 0, self.latestLedger + op.extendTo!);
          if (kind === "restore") e.liveUntil = self.latestLedger + MIN_PERSISTENT_TTL;
        }
        return { status: "PENDING", hash };
      },
      async pollTransaction(hash: string) {
        const s = self.pending.get(hash);
        if (!s) return { status: "NOT_FOUND" };
        const custom = self.hooks.poll?.(s, self.txs.get(hash)!);
        if (custom) return custom;
        return { status: "SUCCESS", ledger: self.latestLedger, returnValue: undefined, resultXdr: { feeCharged: s.fee } };
      },
    };
    const log = (m: string) => self.logs.push(m);
    return { server, passphrase: "Test SDF Network ; September 2015", explorer: "", log, print: log, warn: log } as unknown as Chain;
  }
}
