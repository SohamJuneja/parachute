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
/**
 * An admitted OpenZeppelin smart account's rule and policy entries are extended
 * once they are within 60 days, so they always live past the 30 days admission
 * asks for: a keeper that restarts (its admitted list is in memory) admits them again.
 */
export const OZ_EXTEND_WITHIN_LEDGERS = 60 * LEDGERS_PER_DAY;
/** How often keeper:service runs maintain(). */
export const TTL_MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000;

/** "infra": our own contracts and the shared contracts they use, kept alive first and always; "watched": a registered account's entries, within the rent budget. Default infra. */
export type TtlEntry = {
  label: string;
  key: xdr.LedgerKey;
  group?: "infra" | "watched";
  /** watched: extend once it lives fewer than this many ledgers past the latest (default WATCHED_EXTEND_WITHIN_LEDGERS) */
  within?: number;
};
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
   * rules, keeper-run.ts ourRegistrations), with that policy, the rule ids
   * discovery saw, and the guard pair's pool and debt asset (what the two
   * rules must name). An account running an OZ wasm that is not in this list
   * is left out, like a stranger's contract.
   */
  ozAccounts?: { account: string; policy: string; rules: { pool: number; debt: number }; pool: string; debt: string }[];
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

/** A ContextRuleEntry (storage.rs, v0.8.0) as stored: its context type, signer ids and policy ids. */
export type OzRuleEntry = { context: unknown[]; signers: number[]; policies: number[] };

/** Decodes a ContextRuleEntry ledger entry's value; undefined when it is not one. */
export function ozRuleEntry(val: unknown): OzRuleEntry | undefined {
  const v = (val as { contractData?: { val: xdr.ScVal } } | undefined)?.contractData?.val;
  if (!v) return undefined;
  try {
    const o = scValToNative(v) as { context_type?: unknown; signer_ids?: unknown; policy_ids?: unknown };
    const ids = (x: unknown) => (Array.isArray(x) ? x.map(Number).filter((n) => Number.isInteger(n) && n >= 0) : undefined);
    const signers = ids(o?.signer_ids);
    const policies = ids(o?.policy_ids);
    if (!signers || !policies || !Array.isArray(o.context_type)) return undefined;
    return { context: o.context_type, signers, policies };
  } catch {
    return undefined;
  }
}

/**
 * True when a Parachute policy's Key::Account entry value (AccountState { pool_rule, debt_rule, paused },
 * contracts/oz/policy) has both rules set: what `rules(account)` needs to answer instead of NotInstalled.
 * One rule alone, or an entry kept only for an owner's pause, is false.
 */
export function ozStateHasBothRules(val: unknown): boolean {
  const v = (val as { contractData?: { val: xdr.ScVal } } | undefined)?.contractData?.val;
  if (!v) return false;
  try {
    const o = scValToNative(v) as { pool_rule?: unknown; debt_rule?: unknown };
    const id = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x >= 0;
    return id(o?.pool_rule) && id(o?.debt_rule);
  } catch {
    return false;
  }
}

/** The policy address of a PolicyEntry { policy, count } ledger entry's value (storage.rs); undefined when it is not one. */
function policyEntryAddress(val: unknown): string | undefined {
  const v = (val as { contractData?: { val: xdr.ScVal } } | undefined)?.contractData?.val;
  if (!v) return undefined;
  try {
    const p = (scValToNative(v) as { policy?: unknown }).policy;
    return typeof p === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

export type OzCheckInput = { account: string; policy: string; rules: { pool: number; debt: number }; pool: string; debt: string; ozWasm: ReadonlySet<string> };
/**
 * ok: the account runs a known OZ wasm and its two Parachute rules are exactly
 * what /protect and drill:oz install, so a rescue runs only OZ's code and ours;
 * `liveUntil` is the earliest liveUntilLedgerSeq of the rule entries and their
 * PolicyData, and `entries` are those entries (what OZ extends only when read).
 */
export type OzCheck =
  | { ok: true; latestLedger: number; liveUntil: number; entries: { label: string; key: xdr.LedgerKey }[] }
  | { ok: false; reason: string };

/**
 * Reads an OZ account's code and its two Parachute rules from the ledger (two
 * getLedgerEntries calls) and refuses anything a stranger could attach: other
 * code, a rule that is not CallContract(pool) or CallContract(debt asset), a
 * signer on a rule, or a policy besides the Parachute policy. A rescue runs
 * every policy on the rules it names (do_check_auth enforce loop, storage.rs
 * 680-686), so an extra policy is a stranger's code inside the keeper's
 * transaction. Nothing is simulated.
 */
export async function ozRuleCheck(c: Chain, x: OzCheckInput): Promise<OzCheck> {
  const fail = (reason: string): OzCheck => ({ ok: false, reason });
  if (x.rules.pool === x.rules.debt) return fail(`its pool and debt rules are the same rule (${x.rules.pool})`);
  const who = x.account.slice(0, 8);
  const want = [
    { id: x.rules.pool, contract: x.pool, what: "pool" },
    { id: x.rules.debt, contract: x.debt, what: "debt asset" },
  ];
  const keys = [instanceKey(x.account), ...want.map((w) => ozAccountKey(x.account, "ContextRuleData", w.id))];
  const r = await c.server.getLedgerEntries(...keys);
  const got = new Map(r.entries.map((e) => [keyId(e.key), e]));
  const hash = executableWasmHash(got.get(keyId(keys[0]!))?.val);
  if (hash === undefined) return fail("its instance was not found");
  if (!hash || !x.ozWasm.has(hash)) return fail(`it runs ${hash ? `wasm ${hash.slice(0, 8)}` : "a built-in executable"}, not a known OpenZeppelin smart-account wasm`);
  const lives: number[] = [];
  const entries: { label: string; key: xdr.LedgerKey }[] = [];
  const policyIds = new Set<number>();
  for (const [i, w] of want.entries()) {
    const key = keys[i + 1]!;
    const e = got.get(keyId(key));
    if (!e) return fail(`its ${w.what} rule ${w.id} was not found`);
    const rule = ozRuleEntry(e.val);
    if (!rule) return fail(`its ${w.what} rule ${w.id} is not a context rule`);
    if (rule.context[0] !== "CallContract" || rule.context[1] !== w.contract) return fail(`its rule ${w.id} is not CallContract(${w.what})`);
    if (rule.signers.length) return fail(`its ${w.what} rule ${w.id} has ${rule.signers.length} signer(s); the Parachute rules have none`);
    if (rule.policies.length !== 1) return fail(`its ${w.what} rule ${w.id} has ${rule.policies.length} policies; the Parachute rules have only the Parachute policy`);
    policyIds.add(rule.policies[0]!);
    lives.push(e.liveUntilLedgerSeq ?? 0);
    entries.push({ label: `OZ account ${who} rule ${w.id}`, key });
  }
  const pkeys = [...policyIds].map((id) => ({ id, key: ozAccountKey(x.account, "PolicyData", id) }));
  const p = await c.server.getLedgerEntries(...pkeys.map((k) => k.key));
  const pgot = new Map(p.entries.map((e) => [keyId(e.key), e]));
  for (const k of pkeys) {
    const e = pgot.get(keyId(k.key));
    if (!e) return fail(`the policy entry ${k.id} its rules name was not found`);
    const addr = policyEntryAddress(e.val);
    if (addr !== x.policy) return fail(`its rules name policy ${addr ? addr.slice(0, 8) : "?"}, not the Parachute policy ${x.policy.slice(0, 8)}`);
    lives.push(e.liveUntilLedgerSeq ?? 0);
    entries.push({ label: `OZ account ${who} policy ${k.id}`, key: k.key });
  }
  return { ok: true, latestLedger: Math.max(r.latestLedger, p.latestLedger), liveUntil: Math.min(...lives), entries };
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
  /**
   * Reads an OZ account's rule ids now (the policy's rules(account)),
   * undefined when it reports none: each pass then follows rules its owner
   * replaced. Without it, the ids discovery saved are used.
   */
  ozRules?: (policy: string, account: string) => Promise<{ pool: number; debt: number } | undefined>;
  /**
   * OZ accounts admitted to TTL upkeep. An account is admitted the first time
   * its rule entries live past WATCHED_EXTEND_WITHIN_LEDGERS (its owner paid
   * for at least that much, as /protect does on install); until then the
   * keeper pays nothing for it. A long-running caller passes the same set
   * every pass.
   */
  ozUpkeep?: Set<string>;
};

/**
 * Every entry the dependencies need, ours first:
 *   1. "infra": each contract's instance, the code entry of each Wasm
 *      executable among them (read from the instances, so a new upload is
 *      followed) and our account code (accountWasm);
 *   2. "watched": each registered account whose instance runs accountWasm,
 *      its instance and its Key::Account entry with the guard; and each OZ
 *      account discovery accepted (ozAccounts) that still passes ozRuleCheck
 *      with its current rule ids and is admitted to upkeep (ozUpkeep): its
 *      instance, its registration, its Key::Account entry with the policy and
 *      its rule and policy entries. The code of each OZ wasm a kept account
 *      runs goes with the infra.
 * A registered account running any other executable, or whose instance the
 * RPC does not return (so it cannot be checked), is left out and logged once.
 */
export async function dependencyEntries(c: Chain, d: Dependencies, o: DependencyOptions = {}): Promise<TtlEntry[]> {
  const log = o.log ?? c.log;
  const logged = o.logged ?? new Set<string>();
  const once = (key: string, m: string) => {
    if (logged.has(key)) return;
    logged.add(key);
    log(m);
  };
  const infra = new Map<string, string>();
  for (const x of d.contracts) if (!infra.has(x.id)) infra.set(x.id, x.label);
  const accounts = [...new Set(d.registrations.map((r) => r.account))].filter((a) => !infra.has(a));
  const wasm = await instanceWasm(c, [...infra.keys(), ...accounts]);
  const ozWasm = new Set(d.ozWasm ?? []);
  const upkeep = o.ozUpkeep ?? new Set<string>();

  // OZ accounts: current rule ids, the on-chain rule check, then admission.
  const registered = new Set(accounts);
  const ozListed = new Set<string>();
  const ozKept = new Map<string, { policy: string; entries: { label: string; key: xdr.LedgerKey }[] }>();
  for (const x of d.ozAccounts ?? []) {
    const a = x.account;
    const hash = wasm.get(a);
    if (!registered.has(a) || !hash || !ozWasm.has(hash) || ozKept.has(a)) continue;
    ozListed.add(a);
    let rules = x.rules;
    if (o.ozRules) {
      try {
        const now = await o.ozRules(x.policy, a);
        if (!now) {
          once(`${a}:oz-none`, `ttl: not keeping OpenZeppelin smart account ${a} alive: the Parachute policy reports no rules for it now`);
          continue;
        }
        rules = now;
      } catch (e) {
        log(`ttl: OpenZeppelin smart account ${a}: reading its rules failed, left for the next pass: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
    }
    const check = await ozRuleCheck(c, { ...x, rules, ozWasm });
    if (!check.ok) {
      once(`${a}:oz-check:${check.reason}`, `ttl: not keeping OpenZeppelin smart account ${a} alive: ${check.reason}`);
      continue;
    }
    if (!upkeep.has(a)) {
      const left = check.liveUntil - check.latestLedger;
      if (left <= WATCHED_EXTEND_WITHIN_LEDGERS) {
        once(
          `${a}:oz-young`,
          `ttl: not keeping OpenZeppelin smart account ${a} alive yet: its rule entries live ${(left / LEDGERS_PER_DAY).toFixed(1)} more days, ` +
            `not past ${WATCHED_EXTEND_WITHIN_LEDGERS / LEDGERS_PER_DAY}; its owner extends them on install (as /protect does), and the keeper takes over from there`,
        );
        continue;
      }
      upkeep.add(a);
    }
    ozKept.set(a, { policy: x.policy, entries: check.entries });
  }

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
  for (const a of ozKept.keys()) use(wasm.get(a)!, "OpenZeppelin account");
  for (const [hash, users] of codeUsers) out.push({ label: `code ${hash.slice(0, 8)} (${users.join(", ")})`, key: codeKey(hash), group: "infra" });

  const ours = new Set<string>();
  for (const a of accounts) {
    const hash = wasm.get(a);
    if (hash === d.accountWasm || ozKept.has(a)) {
      ours.add(a);
      continue;
    }
    // An accepted OZ account left out was logged above, with its reason.
    if (ozListed.has(a)) continue;
    const oz = !!hash && ozWasm.has(hash);
    const why =
      hash === undefined
        ? "its instance was not found, so its code cannot be checked"
        : oz
          ? `it runs the OpenZeppelin smart-account wasm ${hash.slice(0, 8)}, but discovery has not seen the Parachute policy's rules for it`
          : `it runs ${hash ? `wasm ${hash.slice(0, 8)}` : "a built-in executable"}, not our account wasm ${d.accountWasm.slice(0, 8)}`;
    once(a, `ttl: ignoring registered account ${a}: ${why}`);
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
  for (const [a, k] of ozKept) {
    // The policy's per-account state is Key::Account(account) too (contracts/oz/policy, save), the guard's key shape.
    out.push({ label: `policy state ${a.slice(0, 8)} @ policy ${k.policy.slice(0, 8)}`, key: registrationKey(k.policy, a), group: "watched" });
    for (const e of k.entries) out.push({ ...e, group: "watched", within: OZ_EXTEND_WITHIN_LEDGERS });
  }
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
  const ready = await prepareFootprintTx(c, kp.publicKey(), op, data, label);
  ready.sign(kp);
  return { tx: ready, maxFee: BigInt(ready.fee) };
}

/** An ExtendFootprintTTL or RestoreFootprint transaction from `source`, simulated and assembled, not signed. */
export async function prepareFootprintTx(c: Chain, source: string, op: xdr.Operation, data: xdr.SorobanTransactionData, label: string): Promise<Transaction> {
  const seq = (await c.server.getAccount(source)).sequenceNumber();
  const tx = new TransactionBuilder(new Account(source, seq), { fee: BASE_FEE, networkPassphrase: c.passphrase })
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
  return rpc.assembleTransaction(tx, withFeeMargin(sim)).build();
}

/**
 * One TTL pass over `entries` (dependencyEntries order: infra, then watched):
 * restores every archived entry, then extends to latestLedger + extendTo
 * (extendTo being the network's maxEntryTtl - 1):
 *   - an infra entry when it is short of that by more than TTL_SLACK_LEDGERS;
 *   - a watched entry only when it lives less than
 *     its `within` (default WATCHED_EXTEND_WITHIN_LEDGERS, 30 days; an
 *     admitted OZ account's rules OZ_EXTEND_WITHIN_LEDGERS, 60) past latestLedger, lowest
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
    // A watched entry's window never reaches past what an extension gives (target - slack), or it would be extended every pass.
    const dueBy = (e: TtlEntry) => (g === "infra" ? target - TTL_SLACK_LEDGERS : Math.min(target - TTL_SLACK_LEDGERS, rows.latestLedger + (e.within ?? WATCHED_EXTEND_WITHIN_LEDGERS)));
    const live = mine.filter((e) => rowOf(rows.rows, e)!.state === "live");
    const list = live.filter((e) => until(rows.rows, e) < dueBy(e));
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
      `${notDue} not due (infra within ${TTL_SLACK_LEDGERS} ledgers of ${target}, watched more than ${WATCHED_EXTEND_WITHIN_LEDGERS} ledgers, or an admitted OZ account's rules ${OZ_EXTEND_WITHIN_LEDGERS}, from expiry); ` +
      `spent ${fmt7(spent)} XLM, ${fmt7(watchedSpent)} of the ${fmt7(rentBudget)} XLM watched budget (extendTo ${extendTo}, max entry TTL ${maxEntryTtl})`,
  );
  return { latestLedger: after.latestLedger, maxEntryTtl, extendTo, before: first.rows, after: after.rows, extended, restored, failed, overBudget, spent, watchedSpent, rentBudget };
}
