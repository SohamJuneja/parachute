// npm run setup:testnet [-- --fresh | --contracts-only]
//
// Deploys the Parachute demo stack to Stellar testnet and opens two identical
// at-risk positions: "protected" (rescue delegate + guard registration) and
// "twin" (same account contract, no delegate). No keeper runs here.
//
// Idempotent: progress is recorded in deployments/testnet.json and checked
// against the chain, so a second run reuses what exists. --fresh archives the
// keys, generates new ones, and redeploys everything under a new run id.
//
// --contracts-only keeps the keys, the pool, the backstop, the SACs and the
// pool's liquidity, and brings our contracts to the current build:
// - demo_oracle is upgraded in place with its admin `upgrade(hash)` (the pool
//   fixes its oracle address at creation, so it must stay the same contract);
// - the guard and rescue delegate reference each other and fix their config at
//   construction, so a new build of either deploys a new pair, under salts
//   named after both wasm hashes;
// - the protected and twin accounts carry their account wasm and delegate in
//   their names, so new ones are opened and registered with the new guard.
//
// Blend facts (blend-capital/blend-contracts-v2 @ v2.0.0, vendor/blend/SOURCES.md):
// - submit(from, spender, to, requests); request types Supply 0,
//   SupplyCollateral 2, Borrow 4 (pool/src/pool/actions.rs:23-34)
// - set_status(0) needs the backstop threshold (pool/src/pool/status.rs)
// - factory.deploy(admin, name, salt, oracle, take_rate, max_positions, min_collateral)

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { ensureFreshPrices, PUSD_PRICE, printHealth, setPrice, XLM_PRICE_0 } from "./lib/demo.ts";
import { ensureLiquidatorFunded, ensurePoolLiquidity, POOL_LIQUIDITY_TARGET } from "./lib/funding.ts";
import {
  accountExists,
  classic,
  contractExists,
  contractIdFor,
  createKey,
  type Deployment,
  fmt7,
  invoke,
  invokeOp,
  KEYS_DIR,
  loadKey,
  loadState,
  log,
  nativeSac,
  newState,
  PASSPHRASE,
  read,
  ROOT,
  S7,
  saltFor,
  saveState,
  server,
  sha256,
  STATE_FILE,
  sv,
  txLink,
  wasmExists,
  explain,
  chain,
} from "./lib/net.ts";
import { assertGuardOracle } from "../packages/core/src/guard-config.ts";
import { ensureOracleAssets } from "../packages/core/src/prices.ts";

const t0 = Date.now();
const FRESH = process.argv.includes("--fresh");
const CONTRACTS_ONLY = process.argv.includes("--contracts-only");
if (FRESH && CONTRACTS_ONLY) throw new Error("--fresh and --contracts-only exclude each other");

const KEY_NAMES = ["admin", "issuer", "lender", "user_owner", "keeper", "liquidator", "twin_owner"] as const;
type KeyName = (typeof KEY_NAMES)[number];

// Scenario numbers, as in contracts/guard/tests (blend_spike.rs, rescue_auth.rs).
const COLLATERAL = 10_000n * S7; // XLM
const BORROW = 1_710n * S7; // PUSD
const KEEP = 400n * S7; // PUSD left in each account
const LENDER_SUPPLY = POOL_LIQUIDITY_TARGET; // 5,000,000 PUSD, so thousands of demo runs (3,420 PUSD borrowed each) never drain the pool
const LP_DEPOSIT = 20_000n * S7;
const TRIGGER = 10_500_000n; // 1.05
const TARGET = 11_500_000n; // 1.15
const CAP = 500n * S7;

const REQ = { SUPPLY: 0, SUPPLY_COLLATERAL: 2, BORROW: 4 } as const;
const request = (type: number, asset: string, amount: bigint) =>
  sv.struct({ address: sv.addr(asset), amount: sv.i128(amount), request_type: sv.u32(type) });

const reserveConfig = (index: number, c: number, l: number, util: number) =>
  sv.struct({
    index: sv.u32(index),
    decimals: sv.u32(7),
    c_factor: sv.u32(c),
    l_factor: sv.u32(l),
    util: sv.u32(util),
    max_util: sv.u32(9_500_000),
    r_base: sv.u32(100_000),
    r_one: sv.u32(500_000),
    r_two: sv.u32(5_000_000),
    r_three: sv.u32(15_000_000),
    reactivity: sv.u32(20),
    supply_cap: sv.i128(1_000_000_000_000_000_000n),
    enabled: sv.bool(true),
  });

const WASMS: Record<string, string> = {
  backstop: "vendor/blend/v2.0.0/backstop_v2.0.0.wasm",
  pool_factory: "vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm",
  pool: "vendor/blend/v2.0.0/pool_v2.0.0.wasm",
  mock_comet: "target/wasm32v1-none/release/mock_comet.wasm",
  demo_oracle: "target/wasm32v1-none/release/demo_oracle.wasm",
  account: "target/wasm32v1-none/release/account.wasm",
  rescue_delegate: "target/wasm32v1-none/release/rescue_delegate.wasm",
  guard: "target/wasm32v1-none/release/guard.wasm",
};

function record(st: Deployment, label: string, hash: string): void {
  st.txs[label] = hash;
  saveState(st);
  log(`  ${label}: ${txLink(hash)}`);
}

async function step(st: Deployment, name: string, f: () => Promise<void>): Promise<void> {
  if (st.done[name]) return;
  await f();
  st.done[name] = true;
  saveState(st);
}

async function main(): Promise<void> {
  // ---------- state and keys ----------
  let st = FRESH ? undefined : loadState();
  if (FRESH && existsSync(KEYS_DIR)) {
    const old = loadState()?.runId ?? "unknown";
    const dest = join(KEYS_DIR, "archive", `${old}-${Date.now()}`);
    mkdirSync(dest, { recursive: true });
    for (const f of readdirSync(KEYS_DIR)) if (f.endsWith(".json")) renameSync(join(KEYS_DIR, f), join(dest, f));
    log(`--fresh: archived old keys to ${dest}`);
  }
  if (!st) st = newState();
  log(`run ${st.runId}, state ${STATE_FILE}`);

  const keys = {} as Record<KeyName, Keypair>;
  for (const n of KEY_NAMES) {
    keys[n] = loadKey(n) ?? createKey(n);
    st.accounts[n] = keys[n].publicKey();
  }
  saveState(st);

  log("funding keys with friendbot");
  for (const n of KEY_NAMES) {
    if (!(await accountExists(keys[n].publicKey()))) {
      await server.fundAddress(keys[n].publicKey());
      log(`  funded ${n} ${keys[n].publicKey()}`);
    }
  }
  const admin = keys.admin;
  const A = admin.publicKey();

  // ---------- assets ----------
  const xlmCli = execFileSync("stellar", ["contract", "id", "asset", "--asset", "native", "--network", "testnet"], {
    encoding: "utf8",
  }).trim();
  if (xlmCli !== nativeSac()) throw new Error(`native SAC mismatch: CLI ${xlmCli} vs SDK ${nativeSac()}`);
  st.assets.xlm = { code: "native", sac: xlmCli };

  const pusd = new Asset("PUSD", keys.issuer.publicKey());
  const pblnd = new Asset("PBLND", keys.issuer.publicKey());
  for (const [name, asset] of [
    ["pusd", pusd],
    ["pblnd", pblnd],
  ] as const) {
    const sac = asset.contractId(PASSPHRASE);
    if (!(await contractExists(sac))) {
      const r = await invokeOp(keys.issuer, Operation.createStellarAssetContract({ asset }), `sac ${asset.getCode()}`);
      record(st, `sac_${name}`, r.hash);
    }
    st.assets[name] = { code: asset.getCode(), issuer: asset.getIssuer()!, sac };
  }
  saveState(st);
  const XLM = st.assets.xlm.sac;
  const PUSD = st.assets.pusd!.sac;
  const PBLND = st.assets.pblnd!.sac;

  // ---------- wasm ----------
  // Always build: a stale wasm on disk would deploy old code.
  log("stellar contract build");
  try {
    execFileSync("stellar", ["contract", "build"], { cwd: ROOT, stdio: "pipe" });
  } catch (e) {
    const err = e as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`stellar contract build failed\n${err.stdout ?? ""}${err.stderr ?? ""}`);
  }
  const missing = Object.values(WASMS).filter((p) => !existsSync(join(ROOT, p)));
  if (missing.length) throw new Error(`missing wasm after build: ${missing.join(", ")}`);
  for (const [name, path] of Object.entries(WASMS)) {
    const wasm = readFileSync(join(ROOT, path));
    const hash = sha256(wasm);
    if (!(await wasmExists(hash))) {
      const r = await invokeOp(admin, Operation.uploadContractWasm({ wasm }), `upload ${name}`);
      record(st, `upload_${name}`, r.hash);
    }
    st.wasm[name] = hash.toString("hex");
  }
  saveState(st);

  // ---------- contracts ----------
  const idOf = (name: string) => contractIdFor(A, saltFor(st.runId, name));
  /** `name` is the key in st.contracts; `saltName` names the salt (default: the same). */
  const deploy = async (name: string, wasm: string, args: ReturnType<typeof sv.addr>[], saltName = name) => {
    const id = idOf(saltName);
    const exists = await contractExists(id);
    if (exists && st.deployedWasm[name] && st.deployedWasm[name] !== st.wasm[wasm] && st.contracts[name] === id) {
      throw new Error(`${name} is deployed with wasm ${st.deployedWasm[name]} but the build is ${st.wasm[wasm]}: run with --fresh or --contracts-only`);
    }
    if (!exists) {
      const op = Operation.createCustomContract({
        address: new Address(A),
        wasmHash: Buffer.from(st.wasm[wasm]!, "hex"),
        salt: saltFor(st.runId, saltName),
        constructorArgs: args,
      });
      const r = await invokeOp(admin, op, `deploy ${name}`);
      record(st, `deploy_${name}`, r.hash);
    }
    st.contracts[name] = id;
    st.deployedWasm[name] = st.wasm[wasm]!;
    saveState(st);
    return id;
  };

  log("deploying contracts");
  const comet = await deploy("mock_comet", "mock_comet", []);
  // The admin may upgrade the oracle in place (the pool fixes its oracle address at creation).
  if (CONTRACTS_ONLY && st.contracts.demo_oracle && st.deployedWasm.demo_oracle !== st.wasm.demo_oracle && (await contractExists(st.contracts.demo_oracle))) {
    const r = await invoke(admin, st.contracts.demo_oracle, "upgrade", [sv.bytes(Buffer.from(st.wasm.demo_oracle!, "hex"))]);
    record(st, `upgrade_demo_oracle_${st.wasm.demo_oracle!.slice(0, 8)}`, r.hash);
    log(`  demo_oracle upgraded in place: ${st.deployedWasm.demo_oracle?.slice(0, 8)} -> ${st.wasm.demo_oracle!.slice(0, 8)}`);
    st.deployedWasm.demo_oracle = st.wasm.demo_oracle!;
    saveState(st);
  }
  const oracle = await deploy("demo_oracle", "demo_oracle", [sv.addr(A)]);
  // Backstop and factory reference each other: both IDs are derived up front.
  const factoryId = idOf("pool_factory");
  const backstop = await deploy("backstop", "backstop", [sv.addr(comet), sv.addr(A), sv.addr(PBLND), sv.addr(PUSD), sv.addr(factoryId), sv.vec([])]);
  await deploy("pool_factory", "pool_factory", [
    sv.struct({ backstop: sv.addr(backstop), blnd_id: sv.addr(PBLND), pool_hash: sv.bytes(Buffer.from(st.wasm.pool!, "hex")) }),
  ]);

  if (!st.contracts.pool || !(await contractExists(st.contracts.pool))) {
    const r = await invoke(admin, factoryId, "deploy", [
      sv.addr(A),
      sv.str("Parachute demo"),
      sv.bytes(saltFor(st.runId, "pool")),
      sv.addr(oracle),
      sv.u32(1_000_000), // backstop take rate 10%
      sv.u32(4), // max positions
      sv.i128(S7), // min collateral $1
    ]);
    st.contracts.pool = Address.fromScVal(r.ret!).toString();
    record(st, "deploy_pool", r.hash);
  }
  const pool = st.contracts.pool;

  // Guard and delegate reference each other: the guard ID is derived up front.
  // A new build of either redeploys the pair (--contracts-only) under salts
  // named after both hashes; a first deploy keeps the plain names.
  const pairChanged = (["guard", "rescue_delegate"] as const).some((k) => st.deployedWasm[k] && st.deployedWasm[k] !== st.wasm[k]);
  // A plain run keeps the pair it finds, and refuses a changed build in deploy().
  const pairTag = CONTRACTS_ONLY && pairChanged ? `${st.wasm.guard!.slice(0, 8)}${st.wasm.rescue_delegate!.slice(0, 8)}` : st.pairTag;
  if (pairTag && pairTag !== st.pairTag) log(`  new guard and rescue_delegate pair ${pairTag}`);
  const salt = (k: string) => (pairTag ? `${k}:${pairTag}` : k);
  const guardId = idOf(salt("guard"));
  const delegate = await deploy("rescue_delegate", "rescue_delegate", [sv.addr(guardId), sv.addr(pool), sv.addr(PUSD)], salt("rescue_delegate"));
  // The guard reads its oracle from pool.get_config() (contracts/guard/src/lib.rs).
  const guard = await deploy("guard", "guard", [sv.addr(pool), sv.addr(PUSD), sv.addr(delegate)], salt("guard"));
  if (pairTag) {
    st.pairTag = pairTag;
    saveState(st);
  }
  // The guard must price positions with the oracle the pool liquidates on
  // (packages/core/src/guard-config.ts). Checked on every run, new or reused.
  const oc = await assertGuardOracle(chain, guard, pool);
  log(`guard oracle ${oc.guardOracle} = pool oracle (get_config)`);

  // The account's owner is an Address (contracts/account). User accounts are
  // not infra: their names carry the account wasm hash, so a new account wasm
  // gets new accounts instead of refusing to run without --fresh.
  const owner = (kp: Keypair) => sv.addr(kp.publicKey());
  const acctName = (role: string) => `${role}_account_${st.wasm.account!.slice(0, 8)}${pairTag ? `_${pairTag}` : ""}`;
  const protectedAcct = await deploy(acctName("protected"), "account", [owner(keys.user_owner), sv.addr(delegate)]);
  const twinAcct = await deploy(acctName("twin"), "account", [owner(keys.twin_owner), sv.void()]);

  // ---------- pool configuration ----------
  log("configuring pool");
  await step(st, "comet_pool", async () => {
    // 100k LP backed by 2,000,000 PBLND + 50,000 PUSD, as in the spike.
    await invoke(admin, comet, "set_pool", [sv.i128(100_000n * S7), sv.addr(PBLND), sv.i128(2_000_000n * S7), sv.addr(PUSD), sv.i128(50_000n * S7)]);
  });
  // set_price takes only listed assets (UnknownAsset 406), none until the admin lists them.
  const listed = await ensureOracleAssets(chain, st, admin);
  if (listed) record(st, `oracle_assets_${st.wasm.demo_oracle!.slice(0, 8)}`, listed.hash);
  await step(st, "initial_prices", async () => {
    record(st, "price_xlm_initial", (await setPrice(st, admin, XLM, XLM_PRICE_0)).hash);
    record(st, "price_pusd_initial", (await setPrice(st, admin, PUSD, PUSD_PRICE)).hash);
  });
  // Prices from an earlier run may be stale: the oracle stamps them when set.
  await ensureFreshPrices(st, admin);

  const reserveList = await read<string[]>(A, pool, "get_reserve_list");
  for (const [asset, cfg, label] of [
    [XLM, reserveConfig(0, 7_500_000, 0, 5_000_000), "xlm"],
    [PUSD, reserveConfig(1, 9_000_000, 9_500_000, 8_500_000), "pusd"],
  ] as const) {
    if (reserveList.includes(asset)) continue;
    // Status 6 (setup): the queued reserve unlocks immediately.
    record(st, `queue_reserve_${label}`, (await invoke(admin, pool, "queue_set_reserve", [sv.addr(asset), cfg])).hash);
    record(st, `set_reserve_${label}`, (await invoke(admin, pool, "set_reserve", [sv.addr(asset)])).hash);
  }

  await step(st, "backstop_deposit", async () => {
    await invoke(admin, comet, "mint", [sv.addr(A), sv.i128(LP_DEPOSIT)]);
    record(st, "backstop_deposit", (await invoke(admin, backstop, "deposit", [sv.addr(A), sv.addr(pool), sv.i128(LP_DEPOSIT)])).hash);
  });

  const status = (await read<{ status: number }>(A, pool, "get_config")).status;
  if (status !== 0) {
    record(st, "set_status_0", (await invoke(admin, pool, "set_status", [sv.u32(0)])).hash);
  }
  log(`  pool status ${(await read<{ status: number }>(A, pool, "get_config")).status}`);

  // ---------- lender ----------
  await step(st, "lender_supply", async () => {
    const lender = keys.lender;
    for (const kp of [lender, keys.user_owner, keys.twin_owner]) {
      await classic(kp, [Operation.changeTrust({ asset: pusd })], `trust PUSD ${kp.publicKey().slice(0, 6)}`);
    }
    await classic(keys.issuer, [Operation.payment({ destination: lender.publicKey(), asset: pusd, amount: fmt7(LENDER_SUPPLY) })], "mint PUSD to lender");
    const r = await invoke(lender, pool, "submit", [
      sv.addr(lender.publicKey()),
      sv.addr(lender.publicKey()),
      sv.addr(lender.publicKey()),
      sv.vec([request(REQ.SUPPLY, PUSD, LENDER_SUPPLY)]),
    ]);
    record(st, "lender_supply", r.hash);
  });
  // Pools set up before the 5,000,000 target get topped up to it once.
  await ensurePoolLiquidity(st, keys.issuer, keys.lender);

  // ---------- liquidator ----------
  // The liquidator pays auction bids in PUSD (keeper/src/liquidation.ts).
  await ensureLiquidatorFunded(st, keys.issuer, keys.liquidator);

  // ---------- user positions ----------
  const users = [
    { name: "protected", account: protectedAcct, owner: keys.user_owner, delegate: delegate as string | null },
    { name: "twin", account: twinAcct, owner: keys.twin_owner, delegate: null },
  ];
  for (const u of users) {
    st.users[u.name] = { account: u.account, owner: u.owner.publicKey(), delegate: u.delegate, guard: st.users[u.name]?.guard ?? null };
    saveState(st);
    const sign = { owners: { [u.account]: u.owner.publicKey() } };
    const self3 = [sv.addr(u.account), sv.addr(u.account), sv.addr(u.account)];
    const balance = (token: string) => read<bigint>(A, token, "balance", [sv.addr(u.account)]);
    const positions = () => read<{ collateral: Record<string, bigint>; liabilities: Record<string, bigint> }>(A, pool, "get_positions", [sv.addr(u.account)]);

    let pos = await positions();
    if (Object.keys(pos.collateral).length === 0) {
      if ((await balance(XLM)) < COLLATERAL) {
        const f = await server.fundAddress(u.account);
        log(`  friendbot funded ${u.name} account: ${txLink(f.txHash)}`);
      }
      const have = await balance(XLM);
      if (have < COLLATERAL) {
        // Top up from the owner if friendbot gave a contract less than 10,000 XLM.
        await invoke(u.owner, XLM, "transfer", [sv.addr(u.owner.publicKey()), sv.addr(u.account), sv.i128(COLLATERAL - have)]);
      }
      log(`  ${u.name} XLM balance ${fmt7(await balance(XLM))}`);
      const r = await invoke(u.owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign);
      record(st, `supply_collateral_${u.name}`, r.hash);
      pos = await positions();
    }
    if (Object.keys(pos.liabilities).length === 0) {
      const r = await invoke(u.owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign);
      record(st, `borrow_${u.name}`, r.hash);
    }
    const pusdBal = await balance(PUSD);
    if (pusdBal > KEEP) {
      // The user spends the rest; 400 PUSD stays in the account as the rescue reserve.
      const r = await invoke(u.owner, PUSD, "transfer", [sv.addr(u.account), sv.addr(u.owner.publicKey()), sv.i128(pusdBal - KEEP)], sign);
      record(st, `spend_${u.name}`, r.hash);
    }
    if (u.delegate) {
      const cfg = await read<unknown>(A, guard, "account_config", [sv.addr(u.account)]);
      if (!cfg) {
        const r = await invoke(u.owner, guard, "register", [sv.addr(u.account), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign);
        record(st, `guard_register_${u.name}`, r.hash);
      }
      st.users[u.name]!.guard = { trigger: TRIGGER.toString(), target: TARGET.toString(), cap: CAP.toString() };
      saveState(st);
    }
    log(`  ${u.name}: PUSD in account ${fmt7(await balance(PUSD))}`);
  }

  await printHealth(st, "Health factors");
  console.log(`\ndeployments: ${STATE_FILE}`);
  console.log(`runtime: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
