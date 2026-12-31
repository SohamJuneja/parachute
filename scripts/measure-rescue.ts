// npm run measure:rescue -- [--rpc-url URL] [--network-passphrase "..."] [--deployment FILE]
//
// Simulates two guard.rescue calls against a network and prints what each
// would use next to that network's per-transaction limits:
//   1. a normal rescue: a new protected account at XLM $0.245 (HF about 1.02);
//   2. an auction-window rescue: XLM $0.225, a user-liquidation auction opened
//      on the account, then [Repay, DeleteLiquidationAuction] in one submit.
// Neither rescue is sent: both are built exactly as the keeper builds them
// (Keeper.prepare: record_allow_nonroot, delegate wrap, enforce simulation).
//
// Keys: the maintainer's .keys/ (admin, user_owner, keeper, liquidator) when all
// are there, otherwise throwaway keys friendbot funds (savedOrThrowawayKeys),
// so it runs on a fresh clone.
//
// It does send setup transactions: deploy and fund one account, supply, borrow,
// register with the guard, set prices (under the shared oracle lock), open the
// auction. At the end XLM goes back to $0.30, the owner cancels the auction
// (request 9) and the lock is released, also on failure.
//
// Values come from the enforce-mode simulation: instructions, diskReadBytes and
// writeBytes from SorobanResources, entry counts from its footprint
// (https://developers.stellar.org/docs/learn/fundamentals/contract-development/contract-interactions/transaction-simulation#resources).
// Stellar RPC's simulateTransaction does not report memory
// (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/simulateTransaction#result),
// so memory prints n/a unless the simulation carries a core_metrics mem_byte
// event; the local harness measures it instead (contracts/guard/tests/common,
// assert_fits_mainnet).
//
// Limits are read from the network's CONFIG_SETTING ledger entries with
// getLedgerEntries (ConfigSettingContractComputeV0, ...LedgerCostV0,
// ...LedgerCostExtV0, ...EventsV0); the same values are listed at
// https://lab.stellar.org/network-limits and, for mainnet,
// https://developers.stellar.org/docs/networks/resource-limits-fees#transaction-limits.
// Since protocol 23 only classic entries (accounts, trustlines) and archived
// Soroban entries are read from disk; live contract entries are read from
// memory and count only toward the footprint limit (same page).

import { existsSync, readFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import type { Deployment, Prepared } from "../packages/core/src/index.ts";
import { explain, loadState, log, newState, REQ, request, S7, saltFor, savedOrThrowawayKeys, sv } from "./lib/net.ts";

// ---------- arguments ----------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function loadDeployment(): Deployment {
  const file = arg("--deployment");
  if (!file) {
    const st = loadState();
    if (!st) throw new Error("missing deployments/testnet.json");
    return st;
  }
  if (!existsSync(file)) throw new Error(`missing ${file}`);
  return { ...newState(), ...(JSON.parse(readFileSync(file, "utf8")) as Partial<Deployment>) } as Deployment;
}

const st = loadDeployment();
const rpcUrl = arg("--rpc-url") ?? st.network.rpc;
const passphrase = arg("--network-passphrase") ?? st.network.passphrase;
// Explorer links only for the deployment's own network (stellar.expert testnet).
const explorer = passphrase === st.network.passphrase && rpcUrl === st.network.rpc ? "https://stellar.expert/explorer/testnet" : "";
const chain = core.makeChain({ rpcUrl, passphrase, explorer, log, print: (m) => console.log(m), warn: (m) => log(`retrying: ${m}`) });

const COLLATERAL = 10_000n * S7;
const BORROW = 1_710n * S7;
const KEEP = 400n * S7;
const TRIGGER = 10_500_000n;
const TARGET = 11_500_000n;
const CAP = 500n * S7;

// ---------- limits ----------

type Limits = {
  instructions: bigint;
  memory: number;
  footprintEntries: number;
  diskReadEntries: number;
  diskReadBytes: number;
  writeEntries: number;
  writeBytes: number;
  eventsBytes: number;
};

async function readLimits(): Promise<Limits> {
  const id = xdr.ConfigSettingId;
  const key = (s: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: s }));
  const res = await chain.server.getLedgerEntries(
    key(id.configSettingContractComputeV0),
    key(id.configSettingContractLedgerCostV0),
    key(id.configSettingContractLedgerCostExtV0),
    key(id.configSettingContractEventsV0),
  );
  const out: Partial<Limits> = {};
  for (const e of res.entries) {
    if (e.val.type !== "configSetting") continue;
    const c = e.val.configSetting;
    if (c.type === "configSettingContractComputeV0") {
      out.instructions = BigInt(c.contractCompute.txMaxInstructions);
      out.memory = c.contractCompute.txMemoryLimit;
    } else if (c.type === "configSettingContractLedgerCostV0") {
      out.diskReadEntries = c.contractLedgerCost.txMaxDiskReadEntries;
      out.diskReadBytes = c.contractLedgerCost.txMaxDiskReadBytes;
      out.writeEntries = c.contractLedgerCost.txMaxWriteLedgerEntries;
      out.writeBytes = c.contractLedgerCost.txMaxWriteBytes;
    } else if (c.type === "configSettingContractLedgerCostExtV0") {
      out.footprintEntries = c.contractLedgerCostExt.txMaxFootprintEntries;
    } else if (c.type === "configSettingContractEventsV0") {
      out.eventsBytes = c.contractEvents.txMaxContractEventsSizeBytes;
    }
  }
  const missing = ["instructions", "memory", "footprintEntries", "diskReadEntries", "diskReadBytes", "writeEntries", "writeBytes", "eventsBytes"].filter(
    (k) => out[k as keyof Limits] === undefined,
  );
  if (missing.length) throw new Error(`config settings not returned by ${rpcUrl}: ${missing.join(", ")}`);
  return out as Limits;
}

// ---------- usage from a simulation ----------

type Usage = {
  instructions: bigint;
  memory: bigint | undefined;
  footprintEntries: number;
  readOnly: number;
  readWrite: number;
  diskReadEntries: number;
  diskReadBytes: number;
  writeEntries: number;
  writeBytes: number;
  eventsBytes: number;
  minResourceFee: string;
};

const DISK_TYPES = new Set(["account", "trustline", "offer", "data", "claimableBalance", "liquidityPool"]);

function usage(sim: Prepared["sim"]): Usage {
  const data = sim.transactionData.build();
  const r = data.resources;
  const ro = r.footprint.readOnly;
  const rw = r.footprint.readWrite;
  const archived = data.ext.type === "resourceExt" ? data.ext.resourceExt.archivedSorobanEntries.length : 0;
  const classic = [...ro, ...rw].filter((k) => DISK_TYPES.has(k.type)).length;
  let memory: bigint | undefined;
  let eventsBytes = sim.result ? sim.result.retval.toXdr().length : 0;
  for (const d of sim.events) {
    const ev = d.event;
    if (ev.type.name === "contract" && d.inSuccessfulContractCall) eventsBytes += ev.toXdr().length;
    if (ev.body.type !== "v0") continue;
    const t = ev.body.v0.topics;
    const sym = (v: xdr.ScVal | undefined) => (v && v.type === "scvSymbol" ? v.value.toString() : undefined);
    if (sym(t[0]) === "core_metrics" && sym(t[1]) === "mem_byte") {
      const v = ev.body.v0.data;
      if (v.type === "scvU64") memory = BigInt(v.value.toString());
    }
  }
  return {
    instructions: BigInt(r.instructions),
    memory,
    footprintEntries: ro.length + rw.length,
    readOnly: ro.length,
    readWrite: rw.length,
    diskReadEntries: classic + archived,
    diskReadBytes: r.diskReadBytes,
    writeEntries: rw.length,
    writeBytes: r.writeBytes,
    eventsBytes,
    minResourceFee: sim.minResourceFee,
  };
}

function report(label: string, p: Prepared, u: Usage, l: Limits): void {
  const pct = (a: bigint | number, b: bigint | number) => `${((Number(a) / Number(b)) * 100).toFixed(1)}%`;
  const row = (name: string, used: bigint | number | undefined, limit: bigint | number, note = "") =>
    console.log(
      `  ${name.padEnd(26)}${(used === undefined ? "n/a" : used.toLocaleString("en-US")).padStart(14)}  of ${limit
        .toLocaleString("en-US")
        .padStart(13)}  ${used === undefined ? "" : pct(used, limit).padStart(6)}${note ? `  ${note}` : ""}`,
    );
  const q = p.quote;
  console.log(`\n${label}`);
  console.log(
    `  quote: HF ${core.fmt7(q.hf)}, needed ${core.fmt7(q.needed_amount)}, amount sent ${core.fmt7(p.amount)}${p.partial ? " (partial, at the max)" : ""}, ` +
      `fee ${core.fmt7(p.fee)} (${q.fee_bps} bps), predicted HF ${core.fmt7(q.hf_after)}`,
  );
  row("CPU instructions", u.instructions, l.instructions);
  row("memory bytes", u.memory, l.memory, u.memory === undefined ? "not reported by RPC simulation" : "");
  row("footprint entries", u.footprintEntries, l.footprintEntries, `${u.readOnly} read-only + ${u.readWrite} read-write`);
  row("disk read entries", u.diskReadEntries, l.diskReadEntries, "classic + archived entries");
  row("disk read bytes", u.diskReadBytes, l.diskReadBytes);
  row("write entries", u.writeEntries, l.writeEntries);
  row("write bytes", u.writeBytes, l.writeBytes);
  row("events + return bytes", u.eventsBytes, l.eventsBytes);
  console.log(`  min resource fee: ${u.minResourceFee} stroops`);
}

// ---------- scenario ----------

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`missing ${what}`);
  return v;
}

async function main(): Promise<void> {
  const { keys } = await savedOrThrowawayKeys(["admin", "user_owner", "keeper", "liquidator"] as const, (a) => chain.server.fundAddress(a), log);
  const { admin, user_owner: owner, keeper: keeperKp, liquidator: liqKp } = keys;
  const pool = need(st.contracts.pool, "pool");
  const guard = need(st.contracts.guard, "guard");
  const delegate = need(st.contracts.rescue_delegate, "rescue_delegate");
  const accountWasm = need(st.wasm.account, "account wasm");
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;

  console.log(`measure:rescue against ${rpcUrl} (${passphrase})`);
  const limits = await readLimits();
  console.log("network per-transaction limits (CONFIG_SETTING entries; see https://lab.stellar.org/network-limits):");
  console.log(`  ${JSON.stringify(limits, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);

  const cash = await core.read<bigint>(chain, admin.publicKey(), PUSD, "balance", [sv.addr(pool)]);
  if (cash < BORROW) throw new Error(`the pool holds ${core.fmt7(cash)} PUSD, less than the ${core.fmt7(BORROW)} borrow`);

  const lock = new core.OracleLock(chain, st, admin, {
    onWait: (w) => log(`oracle lock held by ${w.holder} until ledger ${w.expiresLedger}, about ${w.secondsLeft}s; waiting`),
  });
  const tx = (label: string, s: { hash?: string }) => {
    if (s.hash) log(`  ${label}: ${explorer ? core.txLink(chain, s.hash) : s.hash}`);
  };
  tx("oracle lock", (await lock.acquire()).sent);
  log("took the oracle lock");
  let account: string | undefined;
  let auctionOpen = false;
  const setXlm = async (price: string) => {
    await lock.renew();
    tx(`XLM -> $${price}`, await core.setPrice(chain, st, admin, XLM, core.parse7(price)));
    log(`XLM -> $${price}`);
  };
  // Option 2 owner auth: the owner G address authorizes the account's __check_auth (contracts/account).
  const sign = () => ({ owners: { [account!]: owner.publicKey() } });
  try {
    await core.ensureFreshPrices(chain, st, admin, admin.publicKey());
    await setXlm("0.30");

    const id = `measure:${Date.now().toString(36)}`;
    const dep = await core.deployContract(chain, owner, accountWasm, saltFor(st.runId, id), [sv.addr(owner.publicKey()), sv.addr(delegate)], "deploy measured account");
    account = dep.id;
    tx("deploy account", dep);
    log(`account ${account}`);
    await chain.server.fundAddress(account);
    const self3 = [sv.addr(account), sv.addr(account), sv.addr(account)];
    tx("supply 10,000 XLM", await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign()));
    tx("borrow 1,710 PUSD", await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign()));
    // Spent by sending it to its issuer, which burns it: a throwaway owner has no PUSD trustline.
    tx("spend 1,310 PUSD", await core.invoke(chain, owner, PUSD, "transfer", [sv.addr(account), sv.addr(need(st.assets.pusd!.issuer, "PUSD issuer")), sv.i128(BORROW - KEEP)], sign()));
    tx("guard.register", await core.invoke(chain, owner, guard, "register", [sv.addr(account), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign()));
    log("supplied 10,000 XLM, borrowed 1,710 PUSD, kept 400, registered (trigger 1.05, target 1.15, cap 500)");

    const keeper = new core.Keeper(chain, st, keeperKp);
    await keeper.ensureTrustline();

    // 1. normal rescue
    await setXlm("0.245");
    const p1 = await keeper.prepare(account, delegate);
    const u1 = usage(p1.sim);

    // 2. auction-window rescue
    await setXlm("0.225");
    const liq = new core.Liquidator(chain, st, liqKp, 0n);
    const created = await liq.createAuction({ name: "measured", account, delegate: null });
    auctionOpen = true;
    log(`user-liquidation auction opened at percent ${created.percent}, block ${created.auction.block}`);
    const p2 = await keeper.prepare(account, delegate);
    const u2 = usage(p2.sim);

    report("1. normal rescue at XLM $0.245 (simulated, not sent)", p1, u1, limits);
    report("2. auction-window rescue at XLM $0.225: [Repay, DeleteLiquidationAuction] (simulated, not sent)", p2, u2, limits);
  } finally {
    try {
      await setXlm("0.30");
      if (account && auctionOpen) {
        tx("owner cancels the auction", await core.invoke(chain, owner, pool, "submit", [sv.addr(account), sv.addr(account), sv.addr(account), sv.vec([request(REQ.DELETE_LIQUIDATION, PUSD, 0n)])], sign()));
        log("owner cancelled the auction (request 9)");
      }
    } catch (e) {
      log(`cleanup failed: ${explain(e)}`);
    }
    try {
      tx("release oracle lock", await lock.release());
      log("released the oracle lock");
    } catch (e) {
      log(`could not release the oracle lock (it expires by itself at ledger ${lock.expiresLedger}): ${explain(e)}`);
    }
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
