// TTL maintenance: keeps every ledger entry the keeper depends on alive, the
// way scripts and the keeper service (keeper/src/service.ts) call it.
//
// Protocol facts used here:
// - Every contract instance, contract code and persistent contract-data entry
//   has a TTL (liveUntilLedgerSeq). A persistent entry past it is archived and
//   must be restored with RestoreFootprint before any transaction can use it;
//   anyone may pay to extend or restore any entry
//   (https://developers.stellar.org/docs/learn/fundamentals/contract-development/storage/state-archival).
// - ExtendFootprintTTLOp { extendTo } extends every read-only footprint entry
//   to live until ledgerSeq + extendTo, and extendTo may be at most
//   maxEntryTtl - 1 (stellar-xdr Stellar-transaction.x, ExtendFootprintTTLOp;
//   stellar-core ExtendFootprintTTLOpFrame checks extendTo against
//   stateArchivalSettings.maxEntryTTL - 1).
// - RestoreFootprintOp restores every read-write footprint entry.
// - maxEntryTtl is the network's CONFIG_SETTING_STATE_ARCHIVAL
//   stateArchivalSettings.maxEntryTTL, read here with getLedgerEntries. On
//   testnet at ledger 6,423,093 (protocol 30) it was 3,110,400 ledgers (180 days).
// - getLedgerEntries returns liveUntilLedgerSeq for each entry
//   (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgerEntries);
//   ("May be zero if the entry is no longer live"), so a value below
//   latestLedger means the entry is archived. An entry the call does not
//   return is tried with a restore. Since protocol 23 an InvokeHostFunction
//   also restores archived entries its simulation lists, so a restorePreamble
//   is now rare (https://developers.stellar.org/docs/build/guides/archival/restore-data-js).
// - CONFIG_SETTING_CONTRACT_LEDGER_COST_V0 on testnet: tx_max_disk_read_entries
//   200 and tx_max_write_ledger_entries 200, so TTL_BATCH keys per transaction
//   stay well inside one transaction's limits.
// - @stellar/stellar-sdk 17.4.0: rpc.Api.isSimulationRestore(sim) is
//   isSimulationSuccess(sim) && restorePreamble.transactionData
//   (lib/axios/cjs/rpc/api.js:38-45), so a restore response also passes
//   isSimulationSuccess: check isSimulationRestore first.

import { Account, Address, BASE_FEE, type Keypair, Operation, rpc, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { type Chain, restoreFromPreamble, sendAndPoll, SimFailed, withFeeMargin } from "./chain.ts";

/** Keys per ExtendFootprintTTL or RestoreFootprint transaction. */
export const TTL_BATCH = 25;
/** Ledgers a day at about 5 s a ledger. */
export const LEDGERS_PER_DAY = 17_280;
/** An entry within this many ledgers of the target is left alone (saves a transaction for nothing). */
export const TTL_SLACK_LEDGERS = 720;
/** How often keeper:service runs maintain(). */
export const TTL_MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000;

export type TtlEntry = { label: string; key: xdr.LedgerKey };
export type TtlRow = { label: string; state: "live" | "archived" | "missing"; liveUntil?: number };

export const instanceKey = (contract: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

export const codeKey = (hashHex: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, "hex") }));

/** The guard's Key::Account(account) entry: the account's AccountConfig (contracts/guard/src/lib.rs, register). */
export const registrationKey = (guard: string, account: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(guard).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Account"), new Address(account).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

const keyId = (k: xdr.LedgerKey): string => k.toXDR("base64");

/** The network's state archival settings (CONFIG_SETTING_STATE_ARCHIVAL). */
export async function stateArchival(c: Chain): Promise<{ maxEntryTtl: number; minPersistentTtl: number; minTemporaryTtl: number }> {
  const key = xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival as unknown as xdr.ConfigSettingId }),
  );
  const r = await c.server.getLedgerEntries(key);
  const v = r.entries[0]?.val as unknown as { configSetting?: { stateArchivalSettings?: Record<string, number> } } | undefined;
  const a = v?.configSetting?.stateArchivalSettings;
  if (!a || typeof a.maxEntryTtl !== "number") throw new Error("no CONFIG_SETTING_STATE_ARCHIVAL entry");
  return { maxEntryTtl: a.maxEntryTtl, minPersistentTtl: a.minPersistentTtl!, minTemporaryTtl: a.minTemporaryTtl! };
}

/** liveUntilLedgerSeq of each entry, in the order given. */
export async function readTtls(c: Chain, entries: TtlEntry[]): Promise<{ latestLedger: number; rows: TtlRow[] }> {
  const found = new Map<string, number | undefined>();
  let latestLedger = 0;
  for (let i = 0; i < entries.length; i += 200) {
    const r = await c.server.getLedgerEntries(...entries.slice(i, i + 200).map((e) => e.key));
    latestLedger = Math.max(latestLedger, r.latestLedger);
    for (const e of r.entries) found.set(keyId(e.key), e.liveUntilLedgerSeq);
  }
  const rows = entries.map((e): TtlRow => {
    const id = keyId(e.key);
    if (!found.has(id)) return { label: e.label, state: "missing" };
    const liveUntil = found.get(id);
    return { label: e.label, state: liveUntil !== undefined && liveUntil < latestLedger ? "archived" : "live", liveUntil };
  });
  return { latestLedger, rows };
}

/** What a set of contracts and registrations depend on. */
export type Dependencies = {
  /** contract instances, labelled (the code entries are found from them) */
  contracts: { label: string; id: string }[];
  /** guard registrations: the account's instance, code and Key::Account entry */
  registrations: { guard: string; account: string }[];
};

/**
 * Every entry the dependencies need: each contract's instance, the code entry
 * of each Wasm executable among them (read from the instances, so a new
 * upload is followed), and each registration's Key::Account entry.
 */
export async function dependencyEntries(c: Chain, d: Dependencies): Promise<TtlEntry[]> {
  const contracts = new Map<string, string>();
  for (const x of d.contracts) if (!contracts.has(x.id)) contracts.set(x.id, x.label);
  for (const r of d.registrations) if (!contracts.has(r.account)) contracts.set(r.account, `account ${r.account.slice(0, 8)}`);
  const ids = [...contracts.keys()];
  const out: TtlEntry[] = ids.map((id) => ({ label: `${contracts.get(id)} instance`, key: instanceKey(id) }));
  const codeUsers = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 200) {
    const r = await c.server.getLedgerEntries(...ids.slice(i, i + 200).map(instanceKey));
    for (const e of r.entries) {
      const v = e.val as unknown as { type: string; contractData?: { contract: xdr.ScAddress; val: { type: string; instance?: { executable: { type: string; wasmHash?: { toXDR(f: "hex"): string } } } } } };
      const exe = v.contractData?.val.instance?.executable;
      if (!exe || exe.type !== "contractExecutableWasm" || !exe.wasmHash) continue;
      const hash = exe.wasmHash.toXDR("hex");
      const id = Address.fromScAddress(v.contractData!.contract).toString();
      const label = (contracts.get(id) ?? id).replace(/^account .*/, "account");
      const users = codeUsers.get(hash) ?? [];
      if (!users.includes(label)) users.push(label);
      codeUsers.set(hash, users);
    }
  }
  for (const [hash, users] of codeUsers) out.push({ label: `code ${hash.slice(0, 8)} (${users.join(", ")})`, key: codeKey(hash) });
  for (const r of d.registrations) out.push({ label: `registration ${r.account.slice(0, 8)} @ guard ${r.guard.slice(0, 8)}`, key: registrationKey(r.guard, r.account) });
  return out;
}

export type TtlReport = {
  latestLedger: number;
  maxEntryTtl: number;
  extendTo: number;
  before: TtlRow[];
  after: TtlRow[];
  extended: { hash: string; labels: string[] }[];
  restored: { hash: string; labels: string[] }[];
};

const fmtRow = (r: TtlRow | undefined): string => (!r ? "?" : r.state === "missing" ? "missing" : `${r.state} until ${r.liveUntil}`);

async function soroban(c: Chain, kp: Keypair, op: xdr.Operation, data: xdr.SorobanTransactionData, label: string): Promise<string> {
  const me = kp.publicKey();
  const seq = (await c.server.getAccount(me)).sequenceNumber();
  const tx = new TransactionBuilder(new Account(me, seq), { fee: BASE_FEE, networkPassphrase: c.passphrase })
    .setSorobanData(data)
    .addOperation(op)
    .setTimeout(300)
    .build();
  const sim = await c.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimFailed(`${label}: simulation failed\n${sim.error}`, sim.error, sim.events ?? []);
  // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it first.
  if (rpc.Api.isSimulationRestore(sim)) {
    await restoreFromPreamble(c, kp, sim.restorePreamble, `${label}: restore first`);
    return soroban(c, kp, op, data, label);
  }
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${label}: unexpected simulation response`);
  const ready = rpc.assembleTransaction(tx, withFeeMargin(sim)).build();
  ready.sign(kp);
  return (await sendAndPoll(c, ready, label)).hash;
}

/**
 * Restores every archived entry, then extends every live entry short of
 * latestLedger + extendTo by more than TTL_SLACK_LEDGERS, extendTo being the
 * network's maxEntryTtl - 1. An entry getLedgerEntries does not return is
 * tried with a restore (an archived entry may not be served); if that
 * simulation fails it is reported as missing. Logs every restore and extend
 * with the entry's live_until before and after.
 */
export async function maintainTtl(c: Chain, kp: Keypair, entries: TtlEntry[], log: (m: string) => void = c.log): Promise<TtlReport> {
  const { maxEntryTtl } = await stateArchival(c);
  const extendTo = maxEntryTtl - 1;
  const first = await readTtls(c, entries);
  const restored: TtlReport["restored"] = [];
  const extended: TtlReport["extended"] = [];
  const byLabel = (rows: TtlRow[]) => new Map(rows.map((r) => [r.label, r]));

  const toRestore = entries.filter((_, i) => first.rows[i]!.state !== "live");
  for (const e of toRestore) {
    try {
      const hash = await soroban(c, kp, Operation.restoreFootprint({}), new SorobanDataBuilder().setReadWrite([e.key]).build(), `restore ${e.label}`);
      restored.push({ hash, labels: [e.label] });
    } catch (err) {
      log(`ttl: cannot restore ${e.label} (${fmtRow(first.rows[entries.indexOf(e)])}): ${(err as Error).message.split("\n")[0]}`);
    }
  }
  const mid = restored.length ? await readTtls(c, entries) : first;
  for (const r of restored) for (const l of r.labels) log(`ttl: restored ${l}: ${fmtRow(byLabel(first.rows).get(l))} -> ${fmtRow(byLabel(mid.rows).get(l))}, tx ${r.hash}`);

  const target = mid.latestLedger + extendTo;
  const due = entries.filter((_, i) => {
    const r = mid.rows[i]!;
    return r.state === "live" && (r.liveUntil ?? 0) < target - TTL_SLACK_LEDGERS;
  });
  for (let i = 0; i < due.length; i += TTL_BATCH) {
    const batch = due.slice(i, i + TTL_BATCH);
    const data = new SorobanDataBuilder().setReadOnly(batch.map((e) => e.key)).build();
    const hash = await soroban(c, kp, Operation.extendFootprintTtl({ extendTo }), data, `extend ${batch.length} entries`);
    extended.push({ hash, labels: batch.map((e) => e.label) });
  }
  const after = extended.length ? await readTtls(c, entries) : mid;
  const midBy = byLabel(mid.rows);
  const afterBy = byLabel(after.rows);
  for (const x of extended) for (const l of x.labels) log(`ttl: extended ${l}: ${fmtRow(midBy.get(l))} -> ${fmtRow(afterBy.get(l))}, tx ${x.hash}`);
  const skipped = entries.length - due.length - after.rows.filter((r) => r.state !== "live").length;
  log(`ttl: ${entries.length} entries, ${restored.length} restored, ${due.length} extended in ${extended.length} tx, ${skipped} already within ${TTL_SLACK_LEDGERS} ledgers of ${target} (extendTo ${extendTo}, max entry TTL ${maxEntryTtl})`);
  return { latestLedger: after.latestLedger, maxEntryTtl, extendTo, before: first.rows, after: after.rows, extended, restored };
}
