// SPIKE (feat/migrate): move a plain wallet's Blend loan into its Parachute
// account in one transaction, with contracts/migrator. Testnet, demo pool,
// throwaway friendbot keys. Not part of the product yet.
//
//   node scripts/spike-migrate.ts --hf 1.2            loop (the wallet spent its PUSD)
//   node scripts/spike-migrate.ts --hf 1.05
//   node scripts/spike-migrate.ts --hf 1.05 --own     one pass (the wallet still holds the PUSD)
//   node scripts/spike-migrate.ts --plan-only         step counts for a range of HFs
//
// Writes the result to the scratch file given by --out (JSON).

import { readFileSync, writeFileSync } from "node:fs";
import { Address, Asset, Keypair, Networks, Operation, rpc, scValToNative, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import * as core from "../packages/core/src/index.ts";

const st = core.mergeDeployment(JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8")));
const chain = core.makeChain({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.TESTNET, explorer: "https://stellar.expert/explorer/testnet" });
const { S7, sv, mulFloor, mulCeil, SCALAR_7 } = core;
const SCALAR_12 = 1_000_000_000_000n;

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? undefined : (process.argv[i + 1] ?? "");
};
const has = (n: string) => process.argv.includes(`--${n}`);

// ---------- planner (Blend v2.0.0 HF math, pool/src/pool/health_factor.rs) ----------

type Step = { withdraw: bigint; borrow: bigint };
type PlanIn = { collateral: bigint; debt: bigint; ownRepay: bigint; floor: bigint; m: core.LoanMarket };

/** The largest debt (underlying) `coll` XLM supports at HF `hf`, exact to Blend's rounding direction. */
function maxDebt(coll: bigint, hf: bigint, m: core.LoanMarket): bigint {
  const collBase = mulFloor(mulFloor(coll, m.xlmPrice, SCALAR_7), m.cXlm, SCALAR_7);
  const liab = mulFloor(mulFloor(collBase, SCALAR_7, hf), m.lPusd, SCALAR_7);
  return mulFloor(liab, SCALAR_7, m.pusdPrice);
}
/** The least collateral (underlying) that keeps `debt` at HF `hf`. */
function minColl(debt: bigint, hf: bigint, m: core.LoanMarket): bigint {
  const liabBase = mulCeil(mulCeil(debt, m.pusdPrice, SCALAR_7), SCALAR_7, m.lPusd);
  const collBase = mulCeil(liabBase, hf, SCALAR_7);
  return mulCeil(mulCeil(collBase, SCALAR_7, m.cXlm), SCALAR_7, m.xlmPrice);
}
const shave = (v: bigint) => v - v / 1000n - 1n; // 0.1% under the exact bound, for b/d-token rounding

type Book = { wc: bigint; wd: bigint; ac: bigint; ad: bigint };
type TxPlan = { steps: Step[]; last: bigint | null; hfs: { wallet: bigint; account: bigint }[]; end: Book };
const HF_NONE = -1n;

/**
 * One transaction. At most `maxSteps` steps at `floor`; if the wallet's debt is
 * not gone by then, the last withdrawal leaves the wallet at the combined HF,
 * so both loans end the transaction near the HF the loan had.
 */
export function planTx(b0: Book, ownRepay: bigint, floor: bigint, maxSteps: number, m: core.LoanMarket): TxPlan {
  let { wc, wd, ac, ad } = b0;
  const hEnd = core.hfFrom(wc + ac, wd + ad, m);
  wd -= ownRepay < wd ? ownRepay : wd;
  const steps: Step[] = [];
  const hfs: { wallet: bigint; account: bigint }[] = [];
  const end = (last: bigint | null): TxPlan => ({ steps, last, hfs, end: { wc, wd, ac, ad } });
  if (wd === 0n) return end(null);
  let x = shave(wc - minColl(wd, floor, m));
  if (x <= 0n) throw new Error(`wallet HF is under the floor ${core.fmt7(floor)}: no room to start`);
  for (let i = 0; i < maxSteps; i++) {
    wc -= x;
    ac += x;
    let y = shave(maxDebt(ac, floor, m) - ad);
    if (y <= 0n) throw new Error(`step ${i}: account cannot borrow`);
    if (y >= wd) {
      // margin for interest between simulation and inclusion; Blend refunds the excess to the account
      y = wd + wd / 10_000n + 100n;
      steps.push({ withdraw: x, borrow: y });
      ad += y;
      wd = 0n;
      ac += wc;
      wc = 0n;
      hfs.push({ wallet: HF_NONE, account: core.hfFrom(ac, ad, m) });
      return end(null);
    }
    steps.push({ withdraw: x, borrow: y });
    ad += y;
    wd -= y;
    x = i === maxSteps - 1 ? shave(wc - minColl(wd, hEnd, m)) : shave(wc - minColl(wd, floor, m));
    hfs.push({ wallet: core.hfFrom(wc - x, wd, m), account: core.hfFrom(ac, ad, m) });
  }
  wc -= x;
  ac += x;
  return end(x);
}

export function plan(p: PlanIn): { steps: Step[] } {
  const t = planTx({ wc: p.collateral, wd: p.debt, ac: 0n, ad: 0n }, p.ownRepay, p.floor, 64, p.m);
  if (t.last !== null) throw new Error("more than 64 steps");
  return t;
}

// ---------- chain helpers ----------

type Positions = { liabilities: Map<number, bigint>; collateral: Map<number, bigint>; supply: Map<number, bigint> };
type Reserve = { config: { index: number }; data: { b_rate: bigint; d_rate: bigint } };

const toMap = (o: unknown): Map<number, bigint> => {
  if (o instanceof Map) return new Map([...o].map(([k, v]) => [Number(k), BigInt(v)]));
  return new Map(Object.entries((o ?? {}) as Record<string, bigint>).map(([k, v]) => [Number(k), BigInt(v)]));
};

async function walletLoan(who: string): Promise<{ collateral: bigint; debt: bigint; xi: number; pi: number }> {
  const pool = st.contracts.pool!;
  const [pos, rx, rp] = await Promise.all([
    core.view<Positions>(chain, pool, "get_positions", [sv.addr(who)]),
    core.view<Reserve>(chain, pool, "get_reserve", [sv.addr(st.assets.xlm!.sac)]),
    core.view<Reserve>(chain, pool, "get_reserve", [sv.addr(st.assets.pusd!.sac)]),
  ]);
  const coll = toMap(pos.collateral).get(rx.config.index) ?? 0n;
  const liab = toMap(pos.liabilities).get(rp.config.index) ?? 0n;
  return {
    collateral: (coll * BigInt(rx.data.b_rate)) / SCALAR_12,
    debt: (liab * BigInt(rp.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12,
    xi: rx.config.index,
    pi: rp.config.index,
  };
}

async function sign(kp: Keypair, tx: Transaction, label: string): Promise<core.Sent> {
  tx.sign(kp);
  const s = await core.sendAndPoll(chain, tx, label);
  console.log(`  ${label}: ${s.hash} (fee ${s.feeCharged})`);
  return s;
}

async function soroban(kp: Keypair, op: xdr.Operation, label: string, owners?: Record<string, string>): Promise<core.Sent> {
  return sign(kp, await core.prepareOp(chain, kp.publicKey(), op, label, { owners }), label);
}

async function ensureMigrator(deployer: Keypair): Promise<string> {
  const wasm = readFileSync(new URL("../target/wasm32v1-none/release/migrator.wasm", import.meta.url));
  const hash = core.sha256(wasm);
  if (!(await core.wasmExists(chain, hash))) await soroban(deployer, Operation.uploadContractWasm({ wasm }), "upload migrator wasm");
  const salt = core.sha256(`parachute/migrator/spike/${hash.toString("hex")}`);
  const id = core.contractIdFor(chain, deployer.publicKey(), salt);
  if (!(await core.contractExists(chain, id))) {
    await soroban(deployer, Operation.createCustomContract({ address: new Address(deployer.publicKey()), wasmHash: hash, salt }), "deploy migrator");
  }
  console.log(`migrator ${id} (wasm ${hash.toString("hex").slice(0, 8)})`);
  return id;
}

/**
 * Sizes of a landed transaction. Structure from getTransaction (SDK 17.4
 * returns plain-object XDR, read here through JSON with snake_case keys); byte
 * sizes from the raw base64 the RPC returned.
 */
async function measure(hash: string) {
  const got = await chain.server.getTransaction(hash);
  if (got.status !== "SUCCESS") throw new Error(`measure: ${hash} ${got.status}`);
  // deno-lint-ignore no-explicit-any
  const raw = await (chain.server as any)._getTransaction(hash);
  // deno-lint-ignore no-explicit-any
  const j: any = JSON.parse(JSON.stringify(got, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  const t = j.envelopeXdr.tx.tx;
  const r = t.ext.v1.resources;
  const fp = r.footprint;
  const keys = [...fp.read_only, ...fp.read_write];
  const byKind: Record<string, number> = {};
  for (const k of keys) {
    const kind = Object.keys(k)[0]!;
    const sub = kind === "contract_data" ? `${kind}:${typeof k.contract_data.key === "string" ? k.contract_data.key : Object.keys(k.contract_data.key)[0]}` : kind;
    byKind[sub] = (byKind[sub] ?? 0) + 1;
  }
  const b64 = (x: string) => Buffer.from(x, "base64").length;
  const evs: string[] = (raw.events?.contractEventsXdr ?? []).flat();
  const eventsBytes = evs.reduce((n, e) => n + b64(e), 0);
  // deno-lint-ignore no-explicit-any
  const count = (i: any): number => 1 + (i.sub_invocations ?? []).reduce((n: number, c: unknown) => n + count(c), 0);
  const auth = t.operations[0].body.invoke_host_function.auth;
  return {
    instructions: r.instructions,
    diskReadBytes: r.disk_read_bytes,
    writeBytes: r.write_bytes,
    readOnly: fp.read_only.length,
    readWrite: fp.read_write.length,
    footprint: keys.length,
    footprintByKind: byKind,
    resourceFeeDeclared: t.ext.v1.resource_fee,
    txFeeDeclared: t.fee,
    feeCharged: j.resultXdr.fee_charged,
    txBytes: b64(raw.envelopeXdr),
    contractEvents: evs.length,
    eventsBytes,
    // deno-lint-ignore no-explicit-any
    auth: auth.map((e: any) => ({ cred: typeof e.credentials === "string" ? e.credentials : Object.keys(e.credentials)[0], nodes: count(e.root_invocation), root: e.root_invocation.function.contract_fn.function_name })),
  };
}

async function readLimits() {
  const id = xdr.ConfigSettingId;
  const key = (s: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: s }));
  const res = await chain.server.getLedgerEntries(
    key(id.configSettingContractComputeV0),
    key(id.configSettingContractLedgerCostV0),
    key(id.configSettingContractLedgerCostExtV0),
    key(id.configSettingContractEventsV0),
    key(id.configSettingContractBandwidthV0),
  );
  const out: Record<string, number | string> = {};
  // deno-lint-ignore no-explicit-any
  for (const e of res.entries as any[]) {
    if (e.val.type !== "configSetting") continue;
    const c = e.val.configSetting;
    if (c.type === "configSettingContractComputeV0") {
      out.instructions = String(c.contractCompute.txMaxInstructions);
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
    } else if (c.type === "configSettingContractBandwidthV0") {
      out.txBytes = c.contractBandwidth.txMaxSizeBytes;
    }
  }
  return out;
}

// ---------- scenario ----------

async function main(): Promise<void> {
  const mh = arg("measure");
  if (mh) {
    console.log(JSON.stringify(await measure(mh), null, 2));
    return;
  }
  const m = await core.readMarketView(chain, st);
  const floor = core.parse7(arg("floor") ?? "1.01");
  if (has("plan-only")) {
    console.log(`XLM $${core.fmt7(m.xlmPrice)}, floor ${core.fmt7(floor)}`);
    for (const h of ["1.5", "1.3", "1.2", "1.1", "1.05", "1.03", "1.02"]) {
      const hf = core.parse7(h);
      const collateral = 10_000n * S7;
      const debt = maxDebt(collateral, hf, m);
      try {
        const p = plan({ collateral, debt, ownRepay: 0n, floor, m });
        console.log(`HF ${h}: ${p.steps.length} steps, ${2 * p.steps.length + 2} submits`);
      } catch (e) {
        console.log(`HF ${h}: ${(e as Error).message}`);
      }
    }
    console.log(JSON.stringify(await readLimits()));
    return;
  }
  const hf = core.parse7(arg("hf") ?? "1.2");
  const own = has("own");
  const out = arg("out");

  // wallet: two friendbot accounts merged (about 20,000 XLM), PUSD trustline
  const user = Keypair.random();
  const extra = Keypair.random();
  await Promise.all([chain.server.fundAddress(user.publicKey()), chain.server.fundAddress(extra.publicKey())]);
  const me = user.publicKey();
  console.log(`wallet ${me} (friendbot)`);
  const pusd = new Asset("PUSD", st.assets.pusd!.issuer!);
  const setup = await core.prepareClassic(chain, me, [Operation.accountMerge({ destination: me, source: extra.publicKey() }), Operation.changeTrust({ asset: pusd })]);
  setup.sign(user, extra);
  console.log(`  merge + trustline: ${(await core.sendAndPoll(chain, setup, "merge")).hash}`);

  const migrator = await ensureMigrator(user);

  // the plain wallet's loan: 10,000 XLM collateral, borrow to the target HF
  await core.ensureFreshPrices(chain, st, user);
  const m0 = await core.readMarketView(chain, st);
  const collateral = 10_000n * S7;
  const borrow = maxDebt(collateral, hf, m0) - 1n;
  const open = Operation.invokeContractFunction({
    contract: st.contracts.pool!,
    function: "submit",
    args: [sv.addr(me), sv.addr(me), sv.addr(me), sv.vec([core.request(core.REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, collateral), core.request(core.REQ.BORROW, st.assets.pusd!.sac, borrow)])],
  });
  const openTx = await soroban(user, open, `open wallet loan at HF ${core.fmt7(hf)}`);
  if (!own) {
    // the user spent what they borrowed: send it back to the issuer (burns it)
    const spend = await core.prepareClassic(chain, me, [Operation.payment({ destination: st.assets.pusd!.issuer!, asset: pusd, amount: core.fmt7(borrow) })]);
    await sign(user, spend, "wallet spends its PUSD");
  }

  // the Parachute account, owned by the wallet (the /protect deploy plan)
  const acct = core.protectAccountId(chain, me, 0);
  const dp = core.deployPlan(st, me, 0);
  if (dp.build.kind !== "soroban") throw new Error("deploy plan");
  await soroban(user, dp.build.op, "deploy Parachute account");

  const maxSteps = Number(arg("max-steps") ?? "8");
  const ownBal0 = own ? (await walletLoan(me)).debt : 0n;
  const sweep = arg("sweep");
  if (sweep) {
    // simulate (record mode, not sent) chunk transactions of k steps, to find the first limit hit
    const mNow = await core.readMarketView(chain, st);
    const wl = await walletLoan(me);
    for (const k of sweep.split(",").map(Number)) {
      const p = planTx({ wc: wl.collateral, wd: wl.debt, ac: 0n, ad: 0n }, 0n, floor, k, mNow);
      const op = Operation.invokeContractFunction({
        contract: migrator,
        function: "migrate",
        args: [
          sv.addr(me), sv.addr(acct), sv.addr(st.contracts.pool!), sv.addr(st.assets.xlm!.sac), sv.addr(st.assets.pusd!.sac), sv.i128(0n),
          sv.vec(p.steps.map((s) => sv.struct({ withdraw: sv.i128(s.withdraw), borrow: sv.i128(s.borrow) }))),
          p.last === null ? sv.void() : sv.i128(p.last), sv.addr(st.contracts.guard!), sv.i128(0n),
        ],
      });
      const acc = await chain.server.getAccount(me);
      const t = new TransactionBuilder(acc, { fee: "100", networkPassphrase: chain.passphrase }).addOperation(op).setTimeout(60).build();
      // deno-lint-ignore no-explicit-any
      const raw: any = await (chain.server as any)._simulateTransaction(t);
      if (raw.error) {
        console.log(`sweep k=${k} (${p.steps.length} steps): ${String(raw.error).split("\n")[0]}`);
        continue;
      }
      const sim = await chain.server.simulateTransaction(t);
      // deno-lint-ignore no-explicit-any
      const j: any[] = JSON.parse(JSON.stringify((sim as any).events ?? [], (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      let n = 0;
      let bytes = 0;
      j.forEach((d, i) => {
        if (d.event?.type === "contract" && d.in_successful_contract_call) {
          n++;
          bytes += Buffer.from(raw.events[i], "base64").length - 4; // minus the DiagnosticEvent bool
        }
      });
      const ret = raw.results?.[0]?.xdr ? Buffer.from(raw.results[0].xdr, "base64").length : 0;
      // deno-lint-ignore no-explicit-any
      const jd: any = JSON.parse(JSON.stringify((sim as rpc.Api.SimulateTransactionSuccessResponse).transactionData.build(), (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      console.log(`sweep k=${k} (${p.steps.length} steps): ok, instructions ${jd.resources?.instructions}, contract events ${n} (${bytes + ret} bytes incl. return value), min resource fee ${raw.minResourceFee}`);
    }
  }
  const txs: unknown[] = [];
  for (let n = 1; n <= 10; n++) {
    const mNow = await core.readMarketView(chain, st);
    const [wl, al] = await Promise.all([walletLoan(me), walletLoan(acct)]);
    const book = { wc: wl.collateral, wd: wl.debt, ac: al.collateral, ad: al.debt };
    const hfW = core.hfFrom(wl.collateral, wl.debt, mNow);
    const hfAll = core.hfFrom(book.wc + book.ac, book.wd + book.ad, mNow);
    const held = own && n === 1 ? BigInt(await core.view<bigint>(chain, st.assets.pusd!.sac, "balance", [sv.addr(me)])) : 0n;
    const want = ownBal0 + ownBal0 / 10_000n + 100n;
    const ownBal = n === 1 && own ? (held < want ? held : want) : 0n;
    const p = planTx(book, ownBal, floor, maxSteps, mNow);
    console.log(
      `tx ${n}: wallet ${core.fmt7(wl.collateral)} XLM / ${core.fmt7(wl.debt)} PUSD (HF ${core.fmt7(hfW)}), account ${core.fmt7(al.collateral)} / ${core.fmt7(al.debt)}, combined HF ${core.fmt7(hfAll)} at XLM $${core.fmt7(mNow.xlmPrice)}; ${p.steps.length} steps, ${p.last === null ? "moves the rest" : `chunk, last withdraw ${core.fmt7(p.last)}`}`,
    );
    p.hfs.forEach((h, i) =>
      console.log(
        `  step ${i}: withdraw ${core.fmt7(p.steps[i]!.withdraw)} XLM, borrow ${core.fmt7(p.steps[i]!.borrow)} PUSD; account HF ${core.fmtHf(h.account)}, wallet HF after its next submit ${h.wallet === HF_NONE ? "no debt" : core.fmtHf(h.wallet)}`,
      ),
    );
    const minHf = p.last === null ? 0n : (hfAll * 995n) / 1000n;
    const stepVals = p.steps.map((s) => sv.struct({ withdraw: sv.i128(s.withdraw), borrow: sv.i128(s.borrow) }));
    const op = Operation.invokeContractFunction({
      contract: migrator,
      function: "migrate",
      args: [
        sv.addr(me),
        sv.addr(acct),
        sv.addr(st.contracts.pool!),
        sv.addr(st.assets.xlm!.sac),
        sv.addr(st.assets.pusd!.sac),
        sv.i128(ownBal),
        sv.vec(stepVals),
        p.last === null ? sv.void() : sv.i128(p.last),
        sv.addr(st.contracts.guard!),
        sv.i128(minHf),
      ],
    });
    const t0 = Date.now();
    const tx = await core.prepareOp(chain, me, op, `migrate tx ${n}`, { owners: { [acct]: me } });
    const sent = await sign(user, tx, `migrate tx ${n} (one signature: signTransaction)`);
    const meas = await measure(sent.hash);
    const [hw, ha] = await Promise.all([
      p.last === null ? Promise.resolve(null) : core.view<bigint>(chain, st.contracts.guard!, "health", [sv.addr(me)]),
      core.view<bigint>(chain, st.contracts.guard!, "health", [sv.addr(acct)]),
    ]);
    const row = {
      n,
      tx: sent.hash,
      ledger: sent.ledger,
      seconds: (Date.now() - t0) / 1000,
      steps: p.steps.length,
      submits: 2 * p.steps.length + 2,
      chunk: p.last !== null,
      xlmPrice: core.fmt7(mNow.xlmPrice),
      walletHfBefore: core.fmt7(hfW),
      combinedHfBefore: core.fmt7(hfAll),
      walletHfAfter: hw === null ? "no debt" : core.fmt7(BigInt(hw)),
      accountHfAfter: core.fmt7(BigInt(ha)),
      ...meas,
    };
    console.log(JSON.stringify(row, null, 2));
    txs.push(row);
    if (p.last === null) break;
  }

  const after = await walletLoan(me);
  const loan = await core.readLoan(chain, st, acct);
  const migBal = await Promise.all([st.assets.xlm!.sac, st.assets.pusd!.sac].map((t) => core.view<bigint>(chain, t, "balance", [sv.addr(migrator)])));
  const result = {
    hfTarget: core.fmt7(hf),
    own,
    floor: core.fmt7(floor),
    maxSteps,
    wallet: me,
    account: acct,
    migrator,
    openTx: openTx.hash,
    txs,
    walletAfter: { collateral: core.fmt7(after.collateral), debt: core.fmt7(after.debt) },
    accountAfter: { collateral: core.fmt7(loan.collateralXlm), debt: core.fmt7(loan.debtPusd), hf: core.fmt7(loan.hf), reservePusd: core.fmt7(loan.reservePusd), xlmIdle: core.fmt7(loan.accountXlm) },
    migratorBalances: migBal.map((b) => b.toString()),
    limits: await readLimits(),
  };
  console.log(JSON.stringify({ ...result, txs: undefined }, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
}

main().catch((e) => {
  if (e instanceof core.SimFailed) {
    console.error(e.text.slice(0, 4000));
    for (const d of e.events.slice(-12)) {
      try {
        const ev = d.event();
        console.error("EV", JSON.stringify(scValToNative(xdr.ScVal.scvVec(ev.body().v0().topics())), (_, v) => (typeof v === "bigint" ? v.toString() : v)), JSON.stringify(scValToNative(ev.body().v0().data()), (_, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 600));
      } catch {}
    }
  }
  console.error(core.describeError(e, new core.ErrorNamer(st)));
  process.exit(1);
});

void scValToNative;
void Buffer;
