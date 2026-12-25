// npm run mainnet:rescue -- --dry-run | --live
//
// One real Parachute rescue on Blend's mainnet pool CBAKAZUE ("Fixed v2.1"),
// end to end, with the key in .keys/mainnet.json (npm run mainnet:key), then
// everything closed again. REAL MONEY with --live, which also needs
// PARACHUTE_MAINNET_LIVE=1 in the environment. --dry-run sends nothing.
//
// Steps (each Soroban step is simulated first and its fee printed; a classic
// step's fee is its inclusion fee, 100 stroops an operation):
//   1. upload the account, rescue_delegate and guard wasm (target/ build,
//      checked against wasm/SHA256SUMS), skipping a hash already on mainnet
//   2. deploy the rescue delegate and the guard for CBAKAZUE; the guard reads
//      the pool's oracle from pool.get_config() in its constructor
//   3. deploy a Parachute account owned by the key, send it COLLATERAL XLM,
//      supply it as collateral, register (trigger 1.05, target 1.15, cap), and
//      borrow USDC to HF about 1.04 (the borrowed USDC stays in the account as
//      the rescue reserve)
//   4. a USDC trustline for the key, then the rescue with the key as keeper
//   5. close: the key sends its fee back to the account; if the account's USDC
//      is short of its debt (interest since the borrow), the key buys exactly
//      the shortfall plus TOPUP_MARGIN on the DEX (path payment strict
//      receive, XLM to USDC) and sends it over; the account repays everything
//      and withdraws all collateral in one submit (Blend v2.0.0 actions.rs:
//      a repay above the debt is refunded, 426-431; a withdraw above the
//      balance withdraws it all, 363-377); the account sends its XLM and USDC
//      back to the key; the key burns its USDC dust by paying it to the issuer
//      and removes the trustline (its 0.5 XLM reserve comes back). Prints what
//      came back.
//
// --dry-run: read-only checks (network, pool, oracle, reserves, key balance,
// planned borrow and min collateral), then simulates each step whose inputs
// exist on mainnet already; a step that needs an earlier one (a deploy before
// its wasm is uploaded) is listed as not simulated.
//
// Hard stops: the key holds more than MAX_KEY_XLM; the simulated fees so far
// plus the next step's exceed MAX_FEES_XLM (checked before every send); and,
// before --live sends anything, the projected total exceeds MAX_FEES_XLM. A
// simulated fee is the inclusion fee plus the simulation's minResourceFee;
// the transaction is sent with RESOURCE_FEE_MARGIN_PCT more, refunded unused.
//
// The projection: the uploads' simulated fees, plus the rent of extending each
// new code entry from the minimum persistent TTL it gets at upload to the
// contracts' TTL_EXTEND_TO (the guard's constructor, the delegate's and the
// account's extend their code at once; contracts/*/src/lib.rs keep_alive),
// bounded by upload fee x (extend_to - min_persistent_ttl) / min_persistent_ttl
// (rent is linear in ledgers; the upload fee also pays the write, so this is
// an upper bound), plus REST_ALLOWANCE for every other step.
//
// Mainnet facts, read on 2026-12-24 at ledger 66,170,626 (protocol 30) from
// https://soroban-rpc.mainnet.stellar.gateway.fm:
// - CBAKAZUE runs pool wasm a41fc53d, its backstop CCS4AZ5O backstop wasm
//   c1f4502a and its factory CACUXRNB factory wasm 31328050: the Blend v2.0.0
//   release builds (vendor/blend-v2.1/SOURCES.md).
// - Pool config: oracle CCVTVW2C (7 decimals), bstop_rate 0.2, max_positions
//   6, min_collateral 5.0000000, status 0. Reserves: XLM index 0 (c_factor
//   0.75), Circle USDC index 1 (c_factor and l_factor 0.95).
// - Blend refuses a borrow that leaves effective collateral (after c_factor)
//   under min_collateral (pool/src/pool/submit.rs:188-194 at v2.0.0): 60 XLM
//   at $0.1171613 is 5.27, so the run checks the margin before borrowing.
// - CONFIG_SETTING_STATE_ARCHIVAL maxEntryTtl 3,110,400, as on testnet, so the
//   contracts' TTL constants hold.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Address, Asset, BASE_FEE, Contract, type Keypair, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import * as core from "../../packages/core/src/index.ts";
import type { Deployment, InvokeOpts, Sent } from "../../packages/core/src/index.ts";
import { loadKey, REQ, request, ROOT, S7, sv } from "../lib/net.ts";

const LIVE = process.argv.includes("--live");
const DRY = process.argv.includes("--dry-run");
if (LIVE === DRY) {
  console.error("usage: npm run mainnet:rescue -- --dry-run | --live");
  process.exit(2);
}
// Parachute ships on testnet; a live mainnet run has to be asked for twice.
if (LIVE && process.env.PARACHUTE_MAINNET_LIVE !== "1") {
  console.error(
    "refusing --live: this sends real XLM on mainnet. Parachute runs on testnet for now. " +
      "To run it anyway, set PARACHUTE_MAINNET_LIVE=1 as well (every hard stop still applies). Use --dry-run to see the plan and fees.",
  );
  process.exit(2);
}

const RPC_URL = process.env.MAINNET_RPC_URL ?? "https://soroban-rpc.mainnet.stellar.gateway.fm";
const PASSPHRASE = Networks.PUBLIC;
const EXPLORER = "https://stellar.expert/explorer/public";

const POOL = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO";
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"; // Circle USDC
const USDC = new Asset("USDC", USDC_ISSUER);
const USDC_SAC = USDC.contractId(PASSPHRASE);
const XLM_SAC = Asset.native().contractId(PASSPHRASE);

const MAX_KEY_XLM = 200n * S7;
const MAX_FEES_XLM = 65n * S7;
const COLLATERAL = BigInt(process.env.MAINNET_COLLATERAL_XLM ?? "60") * S7;
const TRIGGER = 10_500_000n;
const TARGET = 11_500_000n;
const CAP = 5n * S7; // USDC per rescue; one rescue here repays about 0.5
const HF_AIM = 10_400_000n;
const HF_FLOOR = 10_000_100n;
/** Effective collateral must clear min_collateral by this much before the borrow. */
const MIN_COLLATERAL_MARGIN_BPS = 300n;
/** USDC bought beyond the interest shortfall at close; burned at the end. */
const TOPUP_MARGIN = 10_000n; // 0.001 USDC
const S12 = 1_000_000_000_000n;
/** Allowance for the steps after the uploads, apart from the code TTL extension. */
const REST_ALLOWANCE = 5n * S7;
const TTL_EXTEND_TO = 3_110_399n;
const WASMS = ["account", "rescue_delegate", "guard"] as const;

const t0 = Date.now();
const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s] ${m}`);
const chain = core.makeChain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE, explorer: EXPLORER, log, print: (m) => console.log(m), warn: (m) => log(`retrying: ${m}`) });
const xlm = (stroops: bigint) => `${core.fmt7(stroops)} XLM`;

class HardStop extends Error {}

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`missing ${what}`);
  return v;
}

/** Fees: simulated (or inclusion) fee of every step sent, or in a dry run simulated. */
const fees = { total: 0n, rows: [] as { step: string; fee: bigint; status: string }[] };
function charge(step: string, fee: bigint, status: string): void {
  if (fees.total + fee > MAX_FEES_XLM) {
    throw new HardStop(`hard stop: ${step} would bring the simulated fees to ${xlm(fees.total + fee)}, over the ${xlm(MAX_FEES_XLM)} limit`);
  }
  fees.total += fee;
  fees.rows.push({ step, fee, status });
}
const skipped: { step: string; why: string }[] = [];
const notSimulated = (step: string, why: string) => {
  skipped.push({ step, why });
  log(`${step}: not simulated (${why})`);
};
const links: [string, string][] = [];

let kp: Keypair;
let me: string;
let keyExists = false;

/**
 * Simulates `op` from the key and prints its fee; with --live, checks the fee
 * limit, signs, sends and waits. In a dry run with no key account on mainnet
 * yet, simulates from a placeholder sequence (simulation does not load the
 * source account for source-account auth).
 */
async function soroban(step: string, op: xdr.Operation, opts: InvokeOpts = {}): Promise<{ sent?: Sent; fee: bigint }> {
  let ready: ReturnType<TransactionBuilder["build"]>;
  if (keyExists) {
    ready = await core.prepareOp(chain, me, op, step, { restorer: LIVE ? kp : undefined, ...opts });
  } else {
    const tx = new TransactionBuilder(new Account(me, "0"), { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(300).build();
    const sim = await chain.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${step}: simulation failed: ${sim.error.split("\n")[0]}`);
    if (rpc.Api.isSimulationRestore(sim)) throw new Error(`${step}: simulation needs a restore first`);
    ready = rpc.assembleTransaction(tx, core.withFeeMargin(sim as rpc.Api.SimulateTransactionSuccessResponse)).build();
  }
  // withFeeMargin raised the resource fee r to r + ceil(r * margin / 100): undo it.
  const sentFee = BigInt(ready.fee);
  const bumped = sentFee - BigInt(BASE_FEE);
  const fee = BigInt(BASE_FEE) + (bumped * 100n) / (100n + core.RESOURCE_FEE_MARGIN_PCT);
  log(`${step}: simulated fee ${xlm(fee)} (sent with up to ${xlm(sentFee)}; the unused part is refunded)`);
  if (!LIVE) {
    charge(step, fee, "simulated");
    return { fee };
  }
  charge(step, fee, "sent");
  ready.sign(kp);
  const sent = await core.sendAndPoll(chain, ready, step);
  links.push([step, sent.hash]);
  log(`  ${core.txLink(chain, sent.hash)} (charged ${xlm(BigInt(sent.feeCharged))})`);
  return { sent, fee };
}

/** A classic transaction from the key: fee is 100 stroops an operation. */
async function classic(step: string, ops: xdr.Operation[]): Promise<Sent | undefined> {
  const fee = BigInt(BASE_FEE) * BigInt(ops.length);
  log(`${step}: classic, fee ${xlm(fee)}`);
  charge(step, fee, LIVE ? "sent" : "not sent (classic)");
  if (!LIVE) return undefined;
  const sent = await core.classic(chain, kp, ops, step);
  links.push([step, sent.hash]);
  log(`  ${core.txLink(chain, sent.hash)}`);
  return sent;
}

const view = <T>(contract: string, method: string, args: xdr.ScVal[] = []) => core.view<T>(chain, contract, method, args);
const stellarAsset = (a: string) => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(a)]);
const balance = (token: string, who: string) => view<bigint>(token, "balance", [sv.addr(who)]).then(BigInt);

type Reserve = { config: { index: number; c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint } };
type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };

function wasmFiles(): Record<(typeof WASMS)[number], { bytes: Buffer; hash: string }> {
  const sums = new Map(
    readFileSync(join(ROOT, "wasm", "SHA256SUMS"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .map(([h, p]) => [p!.split("/").pop()!.replace(".wasm", ""), h!]),
  );
  const out = {} as Record<(typeof WASMS)[number], { bytes: Buffer; hash: string }>;
  for (const n of WASMS) {
    const bytes = readFileSync(join(ROOT, "target", "wasm32v1-none", "release", `${n}.wasm`));
    const hash = core.sha256(bytes).toString("hex");
    if (sums.get(n) !== hash) throw new Error(`target/${n}.wasm is ${hash.slice(0, 8)}, not wasm/SHA256SUMS ${sums.get(n)?.slice(0, 8)}: run npm run verify:wasm -- --build-only`);
    out[n] = { bytes, hash };
  }
  return out;
}

async function main(): Promise<void> {
  console.log(`mainnet:rescue ${LIVE ? "--live (REAL MONEY)" : "--dry-run (sends nothing)"} against ${RPC_URL}`);
  kp = need(loadKey("mainnet"), ".keys/mainnet.json (npm run mainnet:key)");
  me = kp.publicKey();

  // ---------- preflight (read-only) ----------
  const net = await chain.server.getNetwork();
  if (net.passphrase !== PASSPHRASE) throw new Error(`RPC is on "${net.passphrase}", not mainnet`);
  const latest = await chain.server.getLatestLedger();
  log(`network: mainnet, protocol ${latest.protocolVersion}, ledger ${latest.sequence}`);
  const { maxEntryTtl, minPersistentTtl } = await core.stateArchival(chain);
  log(`max entry TTL ${maxEntryTtl} ledgers (the contracts extend to ${3_110_400 - 1})`);
  if (maxEntryTtl !== 3_110_400) log("  note: the network's max entry TTL differs from the contracts' constant; extensions are clamped to the max (soroban-sdk storage.rs:404-409)");

  keyExists = await core.accountExists(chain, me);
  const keyXlm0 = keyExists ? await balance(XLM_SAC, me) : 0n;
  log(`key ${me}: ${keyExists ? xlm(keyXlm0) : "not on mainnet yet (unfunded)"}`);
  if (keyXlm0 > MAX_KEY_XLM) throw new HardStop(`hard stop: the key holds ${xlm(keyXlm0)}, more than ${xlm(MAX_KEY_XLM)}`);
  if (LIVE && !keyExists) throw new Error("the key has no mainnet account: fund it first (see scripts/mainnet/README.md)");

  const cfg = await view<{ oracle: string; status: number; min_collateral: bigint; max_positions: number }>(POOL, "get_config");
  if (Number(cfg.status) !== 0) throw new Error(`pool status ${cfg.status}, not 0 (active)`);
  const list = await view<string[]>(POOL, "get_reserve_list");
  if (list[0] !== XLM_SAC || list[1] !== USDC_SAC) throw new Error(`unexpected reserve list ${list.join(", ")}`);
  const [rx, ru] = await Promise.all([view<Reserve>(POOL, "get_reserve", [sv.addr(XLM_SAC)]), view<Reserve>(POOL, "get_reserve", [sv.addr(USDC_SAC)])]);
  const [px, pu, dec] = await Promise.all([
    view<{ price: bigint; timestamp: bigint }>(cfg.oracle, "lastprice", [stellarAsset(XLM_SAC)]),
    view<{ price: bigint; timestamp: bigint }>(cfg.oracle, "lastprice", [stellarAsset(USDC_SAC)]),
    view<number>(cfg.oracle, "decimals"),
  ]);
  if (Number(dec) !== 7) throw new Error(`oracle has ${dec} decimals; this script assumes 7`);
  const pX = BigInt(px.price);
  const pU = BigInt(pu.price);
  log(`pool ${POOL}: oracle ${cfg.oracle}, min_collateral ${core.fmt7(BigInt(cfg.min_collateral))}, XLM $${core.fmt7(pX)} (c_factor ${rx.config.c_factor}), USDC $${core.fmt7(pU)} (l_factor ${ru.config.l_factor})`);

  // The planned loan, from Blend's own numbers (health_factor.rs).
  const bTokensPlan = (COLLATERAL * S12) / BigInt(rx.data.b_rate);
  const effColl = ((((bTokensPlan * BigInt(rx.data.b_rate)) / S12) * BigInt(rx.config.c_factor)) / S7) * pX / S7;
  const minColl = BigInt(cfg.min_collateral);
  const borrowPlan = (((((effColl * S7) / HF_AIM) * BigInt(ru.config.l_factor)) / S7) * S7) / pU + 1n;
  log(`plan: supply ${xlm(COLLATERAL)} ($${core.fmt7((COLLATERAL * pX) / S7)}), effective collateral ${core.fmt7(effColl)} vs min_collateral ${core.fmt7(minColl)}; borrow about ${core.fmt7(borrowPlan)} USDC to HF ${core.fmt7(HF_AIM)}`);
  if (effColl * 10_000n < minColl * (10_000n + MIN_COLLATERAL_MARGIN_BPS)) {
    throw new HardStop(`effective collateral ${core.fmt7(effColl)} is within ${MIN_COLLATERAL_MARGIN_BPS} bps of min_collateral ${core.fmt7(minColl)}: Blend would refuse the borrow (MinCollateralNotMet). Raise MAINNET_COLLATERAL_XLM.`);
  }
  const fee = core.feeBps(HF_AIM, TRIGGER);
  log(`expected rescue: HF ${core.fmt7(HF_AIM)} -> ${core.fmt7(TARGET)}, about ${core.fmt7(borrowPlan - (borrowPlan * HF_AIM) / TARGET)} USDC repaid, fee about ${fee} bps of it (paid to the key itself)`);

  // ---------- 1. uploads ----------
  const w = wasmFiles();
  const uploads: { n: (typeof WASMS)[number]; op: xdr.Operation; step: string }[] = [];
  for (const n of WASMS) {
    if (await core.wasmExists(chain, Buffer.from(w[n].hash, "hex"))) {
      log(`upload ${n} ${w[n].hash.slice(0, 8)}: already on mainnet, skipped`);
      continue;
    }
    uploads.push({ n, op: Operation.uploadContractWasm({ wasm: w[n].bytes }), step: `upload ${n} (${w[n].bytes.length} bytes, ${w[n].hash.slice(0, 8)})` });
  }
  // Projection before anything is sent (module doc): simulate every upload first.
  {
    const live = LIVE;
    const saved = { total: fees.total, rows: fees.rows.length };
    let up = 0n;
    for (const u of uploads) {
      const tx = new TransactionBuilder(new Account(me, "0"), { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).addOperation(u.op).setTimeout(300).build();
      const sim = await chain.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim) || !rpc.Api.isSimulationSuccess(sim)) throw new Error(`${u.step}: simulation failed`);
      up += BigInt(BASE_FEE) + BigInt(sim.minResourceFee);
    }
    const ext = (up * (TTL_EXTEND_TO - BigInt(minPersistentTtl))) / BigInt(minPersistentTtl);
    const projected = up + ext + REST_ALLOWANCE;
    log(`projection: uploads ${xlm(up)} (simulated) + code TTL extension from ${minPersistentTtl} to ${TTL_EXTEND_TO} ledgers at most ${xlm(ext)} + other steps ${xlm(REST_ALLOWANCE)} = at most ${xlm(projected)} (limit ${xlm(MAX_FEES_XLM)})`);
    if (live && projected > MAX_FEES_XLM) throw new HardStop(`hard stop before sending anything: the projected fees (at most ${xlm(projected)}) exceed ${xlm(MAX_FEES_XLM)}`);
    if (projected > MAX_FEES_XLM) log(`  WARNING: --live would refuse to start: the projection is over ${xlm(MAX_FEES_XLM)}`);
    fees.total = saved.total;
    fees.rows.length = saved.rows;
  }
  for (const u of uploads) await soroban(u.step, u.op);
  const onChain = async (n: (typeof WASMS)[number]) => core.wasmExists(chain, Buffer.from(w[n].hash, "hex"));

  // ---------- 2. delegate and guard ----------
  const tag = `${w.guard.hash.slice(0, 8)}${w.rescue_delegate.hash.slice(0, 8)}`;
  const salt = (name: string) => core.sha256(`parachute:mainnet:${POOL}:${name}:${tag}`);
  const guardId = core.contractIdFor(chain, me, salt("guard"));
  const delegateId = core.contractIdFor(chain, me, salt("rescue_delegate"));
  const accountId = core.contractIdFor(chain, me, salt(`account:${w.account.hash.slice(0, 8)}`));
  log(`ids (deterministic): guard ${guardId}, rescue_delegate ${delegateId}, account ${accountId}`);
  const deploy = async (step: string, n: (typeof WASMS)[number], id: string, s: Uint8Array, args: xdr.ScVal[]): Promise<boolean> => {
    if (await core.contractExists(chain, id)) {
      log(`${step}: exists, skipped`);
      return true;
    }
    if (!(await onChain(n))) {
      notSimulated(step, `needs the ${n} wasm on mainnet (step 1)`);
      return false;
    }
    const op = Operation.createCustomContract({ address: new Address(me), wasmHash: Buffer.from(w[n].hash, "hex"), salt: Buffer.from(s), constructorArgs: args });
    await soroban(step, op);
    return LIVE;
  };
  const haveDelegate = await deploy("deploy rescue_delegate", "rescue_delegate", delegateId, salt("rescue_delegate"), [sv.addr(guardId), sv.addr(POOL), sv.addr(USDC_SAC)]);
  const haveGuard = haveDelegate && (await deploy("deploy guard (reads the pool's oracle)", "guard", guardId, salt("guard"), [sv.addr(POOL), sv.addr(USDC_SAC), sv.addr(delegateId)]));
  if (!haveDelegate) notSimulated("deploy guard", "needs the rescue_delegate (its constructor takes the delegate)");
  if (haveGuard) {
    const oc = await core.checkGuardOracle(chain, guardId, POOL);
    log(`guard oracle ${oc.guardOracle} ${oc.ok ? "=" : "!="} pool oracle ${oc.poolOracle}`);
    if (!oc.ok) throw new Error("guard oracle differs from the pool's");
  }

  // ---------- 3. account, collateral, register, borrow ----------
  const haveAccount = haveGuard && (await deploy("deploy account (owner: the key, delegate)", "account", accountId, salt(`account:${w.account.hash.slice(0, 8)}`), [sv.addr(me), sv.addr(delegateId)]));
  const remaining = [
    "send XLM to the account",
    "supply collateral",
    "register 1.05 / 1.15 / cap",
    "borrow to HF 1.04",
    "USDC trustline for the key",
    "rescue (the key as keeper)",
    "return the fee to the account",
    "buy the interest shortfall (path payment)",
    "repay all and withdraw all collateral",
    "send the account's XLM and USDC back",
    "burn USDC dust and remove the trustline",
  ];
  if (!haveAccount) {
    for (const s of remaining) notSimulated(s, "needs the account, guard and delegate on mainnet");
    return report(keyXlm0);
  }

  const owners = { owners: { [accountId]: me } };
  const self3 = [sv.addr(accountId), sv.addr(accountId), sv.addr(accountId)];
  const submit = (step: string, reqs: xdr.ScVal[]) => soroban(step, new Contract(POOL).call("submit", ...self3, sv.vec(reqs)), owners);
  const positions = () => view<Positions>(POOL, "get_positions", [sv.addr(accountId)]);

  let pos = await positions();
  if (!pos.collateral["0"]) {
    const acctXlm = await balance(XLM_SAC, accountId);
    if (acctXlm < COLLATERAL) await soroban(`send ${xlm(COLLATERAL - acctXlm)} to the account`, new Contract(XLM_SAC).call("transfer", sv.addr(me), sv.addr(accountId), sv.i128(COLLATERAL - acctXlm)));
    await submit(`supply ${xlm(COLLATERAL)} as collateral`, [request(REQ.SUPPLY_COLLATERAL, XLM_SAC, COLLATERAL)]);
  }
  const reg = await view<unknown>(guardId, "account_config", [sv.addr(accountId)]);
  if (!reg) await soroban("register (trigger 1.05, target 1.15, cap 5 USDC)", new Contract(guardId).call("register", sv.addr(accountId), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)), owners);
  if (!LIVE) {
    for (const s of remaining.slice(3)) notSimulated(s, "needs the collateral and registration above on mainnet");
    return report(keyXlm0);
  }

  pos = await positions();
  if (!pos.liabilities["1"]) {
    const bTokens = BigInt(pos.collateral["0"] ?? 0n);
    const coll = ((((bTokens * BigInt(rx.data.b_rate)) / S12) * BigInt(rx.config.c_factor)) / S7) * pX / S7;
    const borrow = (((((coll * S7) / HF_AIM) * BigInt(ru.config.l_factor)) / S7) * S7) / pU + 1n;
    await submit(`borrow ${core.fmt7(borrow)} USDC`, [request(REQ.BORROW, USDC_SAC, borrow)]);
  }
  const hf = BigInt(await view<bigint>(guardId, "health", [sv.addr(accountId)]));
  log(`HF ${core.fmt7(hf)} (trigger ${core.fmt7(TRIGGER)}, Blend floor ${core.fmt7(HF_FLOOR)})`);
  if (hf >= TRIGGER) throw new Error("HF is not under the trigger (XLM moved): nothing to rescue; close with a rerun after it drops, or repay by hand");

  // ---------- 4. rescue ----------
  const st: Deployment = {
    network: { rpc: RPC_URL, passphrase: PASSPHRASE },
    runId: "mainnet",
    accounts: {},
    assets: { xlm: { code: "XLM", sac: XLM_SAC }, pusd: { code: "USDC", issuer: USDC_ISSUER, sac: USDC_SAC } },
    wasm: {},
    deployedWasm: {},
    contracts: { pool: POOL, guard: guardId, rescue_delegate: delegateId, demo_oracle: cfg.oracle },
    users: {},
    txs: {},
    done: {},
  } as unknown as Deployment;
  const hasTrust = BigInt(await view<bigint>(USDC_SAC, "balance", [sv.addr(me)]).catch(() => -1n)) >= 0n;
  if (!hasTrust) await classic("USDC trustline for the key", [Operation.changeTrust({ asset: USDC })]);
  const keeper = new core.Keeper(chain, st, kp);
  keeper.namer.addAccount(accountId, "mainnet account");
  const p = await keeper.prepare(accountId, delegateId);
  log(`rescue: simulated, amount ${core.fmt7(p.amount)} USDC, keeper fee ${core.fmt7(p.fee)} USDC, network fee up to ${xlm(BigInt(p.ready.fee))}`);
  charge("rescue", BigInt(p.ready.fee), "sent");
  const res = await keeper.submit("mainnet", p);
  links.push(["rescue", res.hash]);
  log(`  ${core.txLink(chain, res.hash)}: HF ${core.fmt7(res.report.hf_before)} -> ${core.fmt7(res.report.hf_after)}, repaid ${core.fmt7(res.report.repaid)} USDC, fee ${core.fmt7(res.report.fee)} USDC (${res.report.fee_bps} bps)`);

  // ---------- 5. close ----------
  const keyUsdc = await balance(USDC_SAC, me);
  if (keyUsdc > 0n) await soroban(`return the ${core.fmt7(keyUsdc)} USDC fee to the account`, new Contract(USDC_SAC).call("transfer", sv.addr(me), sv.addr(accountId), sv.i128(keyUsdc)));
  pos = await positions();
  const ruNow = await view<Reserve>(POOL, "get_reserve", [sv.addr(USDC_SAC)]);
  const debt = (BigInt(pos.liabilities["1"] ?? 0n) * BigInt(ruNow.data.d_rate) + S12 - 1n) / S12;
  const acctUsdc = await balance(USDC_SAC, accountId);
  const short = debt - acctUsdc;
  let bought = 0n;
  if (short > -TOPUP_MARGIN) {
    bought = (short > 0n ? short : 0n) + TOPUP_MARGIN;
    const sendMax = (bought * S7 * 12n) / (pX * 10n) + 1n; // 20% over the oracle price
    log(`debt ${core.fmt7(debt)} USDC, account holds ${core.fmt7(acctUsdc)}: buying ${core.fmt7(bought)} USDC for at most ${xlm(sendMax)}`);
    await classic("buy the interest shortfall (path payment strict receive)", [
      Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: core.fmt7(sendMax), destination: me, destAsset: USDC, destAmount: core.fmt7(bought), path: [] }),
    ]);
    await soroban(`send ${core.fmt7(bought)} USDC to the account`, new Contract(USDC_SAC).call("transfer", sv.addr(me), sv.addr(accountId), sv.i128(bought)));
  }
  const usdcIn = await balance(USDC_SAC, accountId);
  const bNow = BigInt(pos.collateral["0"] ?? 0n);
  const rxNow = await view<Reserve>(POOL, "get_reserve", [sv.addr(XLM_SAC)]);
  const collAll = (bNow * BigInt(rxNow.data.b_rate)) / S12 + S7; // above the balance: Blend withdraws it all
  await submit("repay all and withdraw all collateral", [request(REQ.REPAY, USDC_SAC, usdcIn), request(REQ.WITHDRAW_COLLATERAL, XLM_SAC, collAll)]);
  pos = await positions();
  if (Object.keys(pos.liabilities).length || Object.keys(pos.collateral).length) throw new Error(`positions left: ${JSON.stringify(pos, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  const backXlm = await balance(XLM_SAC, accountId);
  const backUsdc = await balance(USDC_SAC, accountId);
  if (backXlm > 0n) await soroban(`send ${xlm(backXlm)} back to the key`, new Contract(XLM_SAC).call("transfer", sv.addr(accountId), sv.addr(me), sv.i128(backXlm)), owners);
  if (backUsdc > 0n) await soroban(`send ${core.fmt7(backUsdc)} USDC back to the key`, new Contract(USDC_SAC).call("transfer", sv.addr(accountId), sv.addr(me), sv.i128(backUsdc)), owners);
  const dust = await balance(USDC_SAC, me);
  const closeOps = [];
  if (dust > 0n) closeOps.push(Operation.payment({ destination: USDC_ISSUER, asset: USDC, amount: core.fmt7(dust) }));
  closeOps.push(Operation.changeTrust({ asset: USDC, limit: "0" }));
  await classic(`burn ${core.fmt7(dust)} USDC dust (pay the issuer) and remove the trustline`, closeOps);
  log(`came back to the key: ${xlm(backXlm)} of the ${xlm(COLLATERAL)} collateral, ${core.fmt7(backUsdc)} USDC (burned with the top-up margin); bought ${core.fmt7(bought)} USDC for interest`);
  return report(keyXlm0);
}

async function report(keyXlm0: bigint): Promise<void> {
  console.log(`\n${LIVE ? "fees (simulated upper bounds of what was sent)" : "fees of the simulated steps"}:`);
  for (const r of fees.rows) console.log(`  ${xlm(r.fee).padStart(18)}  ${r.status.padEnd(18)}  ${r.step}`);
  console.log(`  ${xlm(fees.total).padStart(18)}  total (limit ${xlm(MAX_FEES_XLM)})`);
  if (skipped.length) {
    console.log("\nnot simulated in this run (they need an earlier step on mainnet):");
    for (const s of skipped) console.log(`  - ${s.step}: ${s.why}`);
  }
  if (LIVE) {
    const keyXlm1 = await balance(XLM_SAC, me);
    console.log(`\nkey XLM: ${xlm(keyXlm0)} -> ${xlm(keyXlm1)} (spent ${xlm(keyXlm0 - keyXlm1)}, fees and rent included)`);
    console.log("\ntransactions:");
    for (const [l, h] of links) console.log(`  ${l}: ${core.txLink(chain, h)}`);
  } else {
    console.log("\ndry run: nothing was sent.");
  }
}

main().catch((e) => {
  console.error(e instanceof HardStop ? e.message : core.describeError(e));
  process.exit(1);
});
