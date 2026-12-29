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

import { Account, Address, BASE_FEE, type Keypair, Operation, rpc, scValToNative, SorobanDataBuilder, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { type Chain, fmt7, NeedsRestore, parse7, sendAndPoll, SimFailed, withFeeMargin } from "./chain.ts";

/** Keys per ExtendFootprintTTL or RestoreFootprint transaction. */
export const TTL_BATCH = 25;
/** Ledgers a day at about 5 s a ledger. */
export const LEDGERS_PER_DAY = 17_280;
/** An entry within this many ledgers of the target is left alone (saves a transaction for nothing). */
export const TTL_SLACK_LEDGERS = 720;
/**
 * A watched entry (a registered account's instance or Key::Account entry) is
 * extended only when it lives less than this many ledgers past the latest
 * ledger: 30 days. Anyone can register many accounts of our wasm, each
 * extended to the maximum TTL (180 days on testnet and mainnet), and they cost
 * the keeper nothing until they come within 30 days of expiry. Infra keeps
 * the TTL_SLACK_LEDGERS rule.
 */
export const WATCHED_EXTEND_WITHIN_LEDGERS = 30 * LEDGERS_PER_DAY;
/** How often keeper:service runs maintain(). */
export const TTL_MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000;

/** "infra": our own contracts and the shared contracts they use, kept alive first and always; "watched": a registered account's entries, within the rent budget. Default infra. */
export type TtlEntry = { label: string; key: xdr.LedgerKey; group?: "infra" | "watched" };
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
  /** guard registrations: the account's instance and Key::Account entry */
  registrations: { guard: string; account: string }[];
  /**
   * Our account wasm hash (deployments/testnet.json wasm.account). A
   * registered account whose instance runs any other executable is not ours:
   * anyone can register a contract of their own with the guard, so without
   * this check a keeper would pay rent for strangers' instances and code.
   */
  accountWasm: string;
  /** OpenZeppelin smart-account wasm hashes the keepers accept (deployments/testnet.json wasm.oz_account) */
  ozWasm?: string[];
  /**
   * The OZ accounts discovery accepted (the Parachute policy reported their
   * rules, keeper-run.ts ourRegistrations), with that policy and the rule ids.
   * An account running an OZ wasm that is not in this list is left out, like a
   * stranger's contract.
   */
  ozAccounts?: { account: string; policy: string; rules: { pool: number; debt: number } }[];
};

/**
 * A persistent entry of an OZ smart account: SmartAccountStorageKey::<variant>(id),
 * a #[contracttype] enum, so the key is vec [symbol variant, u32 id]
 * (OZ v0.8.0 packages/accounts/src/smart_account/storage.rs).
 */
export const ozAccountKey = (account: string, variant: "ContextRuleData" | "SignerData" | "PolicyData", id: number): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(account).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), xdr.ScVal.scvU32(id)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

/** signer_ids and policy_ids of a ContextRuleEntry ledger entry's value (storage.rs ContextRuleEntry); undefined when it is not one. */
export function ruleEntryIds(val: unknown): { signers: number[]; policies: number[] } | undefined {
  const v = (val as { contractData?: { val: xdr.ScVal } } | undefined)?.contractData?.val;
  if (!v) return undefined;
  try {
    const o = scValToNative(v) as { signer_ids?: unknown; policy_ids?: unknown };
    const ids = (x: unknown) => (Array.isArray(x) ? x.map(Number).filter((n) => Number.isInteger(n) && n >= 0) : undefined);
    const signers = ids(o?.signer_ids);
    const policies = ids(o?.policy_ids);
    return signers && policies ? { signers, policies } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What an OZ account's rescue reads of its own storage that nobody else keeps
 * alive: the two rules' ContextRuleData, and the SignerData and PolicyData
 * each rule refers to (do_check_auth reads them through get_context_rule,
 * storage.rs:229-244 and 1571-1600). OZ extends them only when they are read,
 * to 30 days (get_persistent_entry, storage.rs:1604-1615;
 * SMART_ACCOUNT_EXTEND_AMOUNT, mod.rs:570), so an account untouched for a
 * month would have its rescue wait on a restore. The account's instance and
 * code and the policy's Key::Account entry are listed by the caller. A rule
 * entry the RPC does not return (archived past the RPC, or removed) is still
 * listed, so it shows as missing.
 */
export async function ozAccountEntries(c: Chain, oz: NonNullable<Dependencies["ozAccounts"]>): Promise<TtlEntry[]> {
  const rules = oz.flatMap(({ account, rules: r }) =>
    [...new Set([r.pool, r.debt])].map((id) => ({ account, id, key: ozAccountKey(account, "ContextRuleData", id) })),
  );
  const vals = new Map<string, unknown>();
  for (let i = 0; i < rules.length; i += 200) {
    const r = await c.server.getLedgerEntries(...rules.slice(i, i + 200).map((x) => x.key));
    for (const e of r.entries) vals.set(keyId(e.key), e.val);
  }
  const out: TtlEntry[] = [];
  const seen = new Set<string>();
  const push = (label: string, key: xdr.LedgerKey) => {
    const id = keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ label, key, group: "watched" });
  };
  for (const r of rules) {
    const who = r.account.slice(0, 8);
    push(`OZ account ${who} rule ${r.id}`, r.key);
    const ids = ruleEntryIds(vals.get(keyId(r.key)));
    for (const id of ids?.signers ?? []) push(`OZ account ${who} signer ${id}`, ozAccountKey(r.account, "SignerData", id));
    for (const id of ids?.policies ?? []) push(`OZ account ${who} policy ${id}`, ozAccountKey(r.account, "PolicyData", id));
  }
  return out;
}

/** The Wasm hash (hex) a contract instance entry runs, null for a built-in executable such as a SAC, undefined when the entry is not an instance. */
export function executableWasmHash(val: unknown): string | null | undefined {
  const v = val as { contractData?: { val: { type: string; instance?: { executable: { type: string; wasmHash?: { toXDR(f: "hex"): string } } } } } };
  const exe = v.contractData?.val.instance?.executable;
  if (!exe) return undefined;
  return exe.type === "contractExecutableWasm" && exe.wasmHash ? exe.wasmHash.toXDR("hex") : null;
}

/** The executable of each contract that has an instance entry the RPC returns (live or archived). */
export async function instanceWasm(c: Chain, ids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += 200) {
    const r = await c.server.getLedgerEntries(...ids.slice(i, i + 200).map(instanceKey));
    for (const e of r.entries) {
      const hash = executableWasmHash(e.val);
      if (hash === undefined) continue;
      const v = e.val as unknown as { contractData: { contract: xdr.ScAddress } };
      out.set(Address.fromScAddress(v.contractData.contract).toString(), hash);
    }
  }
  return out;
}

export type DependencyOptions = {
  log?: (m: string) => void;
  /** Accounts already logged as ignored (a long-running caller passes the same set every pass, so each is logged once). */
  logged?: Set<string>;
};

/**
 * Every entry the dependencies need, ours first:
 *   1. "infra": each contract's instance, the code entry of each Wasm
 *      executable among them (read from the instances, so a new upload is
 *      followed) and our account code (accountWasm);
 *   2. "watched": each registered account whose instance runs accountWasm, or
 *      an OZ wasm (ozWasm) when discovery accepted it (ozAccounts), its
 *      instance and its Key::Account entry with the guard; the code of each
 *      OZ wasm an accepted account runs goes with the infra, and an accepted
 *      OZ account also has its Key::Account entry with the policy and its own
 *      rule entries watched (ozAccountEntries).
 * A registered account running any other executable, or whose instance the
 * RPC does not return (so it cannot be checked), is left out and logged once.
 */
export async function dependencyEntries(c: Chain, d: Dependencies, o: DependencyOptions = {}): Promise<TtlEntry[]> {
  const log = o.log ?? c.log;
  const logged = o.logged ?? new Set<string>();
  const infra = new Map<string, string>();
  for (const x of d.contracts) if (!infra.has(x.id)) infra.set(x.id, x.label);
  const accounts = [...new Set(d.registrations.map((r) => r.account))].filter((a) => !infra.has(a));
  const wasm = await instanceWasm(c, [...infra.keys(), ...accounts]);

  const out: TtlEntry[] = [...infra].map(([id, label]) => ({ label: `${label} instance`, key: instanceKey(id), group: "infra" }));
  const codeUsers = new Map<string, string[]>();
  const use = (hash: string, label: string) => {
    const users = codeUsers.get(hash) ?? [];
    if (!users.includes(label)) users.push(label);
    codeUsers.set(hash, users);
  };
  for (const [id, label] of infra) {
    const hash = wasm.get(id);
    if (hash) use(hash, label);
  }
  use(d.accountWasm, "account");
  const ozWasm = new Set(d.ozWasm ?? []);
  const ozAccepted = new Set((d.ozAccounts ?? []).map((x) => x.account));
  for (const a of accounts) {
    const hash = wasm.get(a);
    if (hash && ozWasm.has(hash) && ozAccepted.has(a)) use(hash, "OpenZeppelin account");
  }
  for (const [hash, users] of codeUsers) out.push({ label: `code ${hash.slice(0, 8)} (${users.join(", ")})`, key: codeKey(hash), group: "infra" });

  const ours = new Set<string>();
  for (const a of accounts) {
    const hash = wasm.get(a);
    const oz = !!hash && ozWasm.has(hash);
    if (hash === d.accountWasm || (oz && ozAccepted.has(a))) {
      ours.add(a);
      continue;
    }
    if (logged.has(a)) continue;
    logged.add(a);
    const why =
      hash === undefined
        ? "its instance was not found, so its code cannot be checked"
        : oz
          ? `it runs the OpenZeppelin smart-account wasm ${hash.slice(0, 8)}, but discovery has not seen the Parachute policy's rules for it`
          : `it runs ${hash ? `wasm ${hash.slice(0, 8)}` : "a built-in executable"}, not our account wasm ${d.accountWasm.slice(0, 8)}`;
    log(`ttl: ignoring registered account ${a}: ${why}`);
  }
  const instanceDone = new Set<string>();
  for (const r of d.registrations) {
    if (!ours.has(r.account)) continue;
    if (!instanceDone.has(r.account)) {
      instanceDone.add(r.account);
      out.push({ label: `account ${r.account.slice(0, 8)} instance`, key: instanceKey(r.account), group: "watched" });
    }
    out.push({ label: `registration ${r.account.slice(0, 8)} @ guard ${r.guard.slice(0, 8)}`, key: registrationKey(r.guard, r.account), group: "watched" });
  }
  const oz = (d.ozAccounts ?? []).filter((x) => ours.has(x.account));
  for (const x of oz) {
    // The policy's per-account state is Key::Account(account) too (contracts/oz/policy, save), the guard's key shape.
    out.push({ label: `policy state ${x.account.slice(0, 8)} @ policy ${x.policy.slice(0, 8)}`, key: registrationKey(x.policy, x.account), group: "watched" });
  }
  out.push(...(await ozAccountEntries(c, oz)));
  return out;
}

/** Default most one maintenance pass spends on watched accounts, in stroops (5 XLM). keeper:service and npm run ttl read TTL_RENT_BUDGET_XLM. */
export const DEFAULT_TTL_RENT_BUDGET = 50_000_000n;

/** A rent budget in XLM (up to 7 decimals) as stroops; empty or undefined gives the default. */
export function parseRentBudget(xlm: string | undefined): bigint {
  if (xlm === undefined || xlm.trim() === "") return DEFAULT_TTL_RENT_BUDGET;
  return parse7(xlm);
}

export type TtlReport = {
  latestLedger: number;
  maxEntryTtl: number;
  extendTo: number;
  before: TtlRow[];
  after: TtlRow[];
  extended: { hash: string; labels: string[]; fee: bigint }[];
  restored: { hash: string; labels: string[]; fee: bigint }[];
  /** batches whose transaction failed; later batches still ran */
  failed: { labels: string[]; error: string }[];
  /** watched entries left for a later pass because the rent budget was reached */
  overBudget: string[];
  /** fees charged in this pass, stroops, infra included */
  spent: bigint;
  /** the part of `spent` that went to watched entries: what the rent budget limits */
  watchedSpent: bigint;
  rentBudget: bigint;
};

export type MaintainOptions = {
  /** Most this pass spends on watched entries, in stroops. Infra is ours and always kept alive, outside the budget. Default DEFAULT_TTL_RENT_BUDGET. */
  rentBudget?: bigint;
};

const fmtRow = (r: TtlRow | undefined): string => (!r ? "?" : r.state === "missing" ? "missing" : `${r.state} until ${r.liveUntil}`);
const group = (e: TtlEntry): "infra" | "watched" => e.group ?? "infra";

/** A signed ExtendFootprintTTL or RestoreFootprint transaction and the most it can cost (its declared fee, stroops). */
async function prepareTtlTx(c: Chain, kp: Keypair, op: xdr.Operation, data: xdr.SorobanTransactionData, label: string): Promise<{ tx: Transaction; maxFee: bigint }> {
  const me = kp.publicKey();
  const seq = (await c.server.getAccount(me)).sequenceNumber();
  const tx = new TransactionBuilder(new Account(me, seq), { fee: BASE_FEE, networkPassphrase: c.passphrase })
    .setSorobanData(data)
    .addOperation(op)
    .setTimeout(300)
    .build();
  const sim = await c.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimFailed(`${label}: simulation failed\n${sim.error}`, sim.error, sim.events ?? []);
  // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it
  // first. An entry read as live a moment ago is archived now: the next pass restores it.
  if (rpc.Api.isSimulationRestore(sim)) throw new NeedsRestore(`${label}: an entry was archived since it was read; the next pass restores it`);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${label}: unexpected simulation response`);
  const ready = rpc.assembleTransaction(tx, withFeeMargin(sim)).build();
  ready.sign(kp);
  return { tx: ready, maxFee: BigInt(ready.fee) };
}

/**
 * One TTL pass over `entries` (dependencyEntries order: infra, then watched):
 * restores every archived entry, then extends to latestLedger + extendTo
 * (extendTo being the network's maxEntryTtl - 1):
 *   - an infra entry when it is short of that by more than TTL_SLACK_LEDGERS;
 *   - a watched entry only when it lives less than
 *     WATCHED_EXTEND_WITHIN_LEDGERS (30 days) past latestLedger, lowest
 *     live_until first (not in input or registration order), so the entries
 *     nearest expiry are served first when the budget runs out.
 * Watched restores also go lowest live_until first. Infra entries go first, in
 * their own transactions, so a watched account can never crowd them out.
 *
 * Each restore and each batch of TTL_BATCH extends is its own transaction in
 * its own try/catch: a failure is logged and the pass goes on. Watched entries
 * stop at the rent budget: a watched transaction is sent only while the fees
 * already charged for watched entries in this pass plus its declared fee stay
 * within it; the rest are logged and wait for a later pass. Infra fees do not
 * count against it, so a costly day for our own entries (a fresh code upload
 * extended to the maximum, say) does not starve the accounts.
 *
 * An entry getLedgerEntries does not return is tried with a restore (an
 * archived entry may not be served); if that fails it is reported as missing.
 * Logs every restore and extend with the entry's live_until before and after.
 */
export async function maintainTtl(c: Chain, kp: Keypair, entries: TtlEntry[], log: (m: string) => void = c.log, o: MaintainOptions = {}): Promise<TtlReport> {
  const rentBudget = o.rentBudget ?? DEFAULT_TTL_RENT_BUDGET;
  const { maxEntryTtl } = await stateArchival(c);
  const extendTo = maxEntryTtl - 1;
  const ordered = [...entries.filter((e) => group(e) === "infra"), ...entries.filter((e) => group(e) === "watched")];
  const first = await readTtls(c, ordered);
  const rowOf = (rows: TtlRow[], e: TtlEntry) => rows[ordered.indexOf(e)];
  const at = (rows: TtlRow[], l: string) => rows[ordered.findIndex((e) => e.label === l)];
  const restored: TtlReport["restored"] = [];
  const extended: TtlReport["extended"] = [];
  const failed: TtlReport["failed"] = [];
  const overBudget: string[] = [];
  let spent = 0n;
  let watchedSpent = 0n;
  let budgetLogged = false;

  /** Sends one transaction, unless it is a watched one that would go over the budget. */
  const run = async (kind: "restore" | "extend", batch: TtlEntry[], op: xdr.Operation, data: xdr.SorobanTransactionData, into: TtlReport["extended"]): Promise<void> => {
    const labels = batch.map((e) => e.label);
    const what = kind === "restore" ? `restore ${labels[0]}` : `extend ${batch.length} ${group(batch[0]!)} entries`;
    try {
      const p = await prepareTtlTx(c, kp, op, data, what);
      const watched = group(batch[0]!) === "watched";
      if (watched && watchedSpent + p.maxFee > rentBudget) {
        overBudget.push(...labels);
        if (!budgetLogged) {
          budgetLogged = true;
          log(`ttl: rent budget reached: spent ${fmt7(watchedSpent)} of ${fmt7(rentBudget)} XLM on watched accounts this pass and the next watched transaction may cost ${fmt7(p.maxFee)}; no more watched entries are extended or restored this pass`);
        }
        return;
      }
      const sent = await sendAndPoll(c, p.tx, what);
      const fee = BigInt(sent.feeCharged);
      spent += fee;
      if (watched) watchedSpent += fee;
      into.push({ hash: sent.hash, labels, fee });
    } catch (err) {
      const error = (err as Error).message.split("\n")[0]!;
      failed.push({ labels, error });
      log(`ttl: ${what} failed, going on with the next: ${error}`);
    }
  };

  // Infra first, all of it (restores, then extends), then the watched accounts.
  let rows = first;
  let target = first.latestLedger + extendTo;
  const beforeExtend = new Map<string, TtlRow | undefined>();
  let notDue = 0;
  const until = (rs: TtlRow[], e: TtlEntry) => rowOf(rs, e)!.liveUntil ?? -1;
  for (const g of ["infra", "watched"] as const) {
    const mine = ordered.filter((e) => group(e) === g);
    const before = restored.length;
    const archived = mine.filter((x) => rowOf(first.rows, x)!.state !== "live");
    if (g === "watched") archived.sort((a, b) => until(first.rows, a) - until(first.rows, b));
    for (const e of archived) {
      if (g === "watched" && budgetLogged) {
        overBudget.push(e.label);
        continue;
      }
      await run("restore", [e], Operation.restoreFootprint({}), new SorobanDataBuilder().setReadWrite([e.key]).build(), restored);
    }
    if (restored.length > before) rows = await readTtls(c, ordered);
    for (const r of restored.slice(before)) for (const l of r.labels) log(`ttl: restored ${l}: ${fmtRow(at(first.rows, l))} -> ${fmtRow(at(rows.rows, l))}, tx ${r.hash}`);
    target = rows.latestLedger + extendTo;
    const dueBy = g === "infra" ? target - TTL_SLACK_LEDGERS : rows.latestLedger + WATCHED_EXTEND_WITHIN_LEDGERS;
    const live = mine.filter((e) => rowOf(rows.rows, e)!.state === "live");
    const list = live.filter((e) => until(rows.rows, e) < dueBy);
    if (g === "watched") list.sort((a, b) => until(rows.rows, a) - until(rows.rows, b));
    notDue += live.length - list.length;
    for (const e of list) beforeExtend.set(e.label, rowOf(rows.rows, e));
    for (let i = 0; i < list.length; i += TTL_BATCH) {
      const batch = list.slice(i, i + TTL_BATCH);
      if (g === "watched" && budgetLogged) {
        overBudget.push(...batch.map((e) => e.label));
        continue;
      }
      await run("extend", batch, Operation.extendFootprintTtl({ extendTo }), new SorobanDataBuilder().setReadOnly(batch.map((e) => e.key)).build(), extended);
    }
  }
  const after = extended.length ? await readTtls(c, ordered) : rows;
  for (const x of extended) for (const l of x.labels) log(`ttl: extended ${l}: ${fmtRow(beforeExtend.get(l))} -> ${fmtRow(at(after.rows, l))}, tx ${x.hash}`);
  const extendedCount = extended.reduce((n, x) => n + x.labels.length, 0);
  log(
    `ttl: ${ordered.length} entries, ${restored.length} restored, ${extendedCount} extended in ${extended.length} tx, ` +
      `${failed.length} failed tx, ${overBudget.length} watched entries over the rent budget, ` +
      `${notDue} not due (infra within ${TTL_SLACK_LEDGERS} ledgers of ${target}, watched more than ${WATCHED_EXTEND_WITHIN_LEDGERS} ledgers from expiry); ` +
      `spent ${fmt7(spent)} XLM, ${fmt7(watchedSpent)} of the ${fmt7(rentBudget)} XLM watched budget (extendTo ${extendTo}, max entry TTL ${maxEntryTtl})`,
  );
  return { latestLedger: after.latestLedger, maxEntryTtl, extendTo, before: first.rows, after: after.rows, extended, restored, failed, overBudget, spent, watchedSpent, rentBudget };
}
