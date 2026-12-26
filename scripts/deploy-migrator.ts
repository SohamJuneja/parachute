// npm run deploy:migrator
//
// Builds contracts/migrator, uploads its wasm unless that exact code is on
// testnet, and deploys one migrator per guard: the demo pool's guard
// (contracts.migrator) and Blend TestnetV2's guard (blendTestnetPool.migrator).
// The migrator's constructor reads the pool and debt asset from the guard's
// config (contracts/migrator/src/lib.rs), so each instance is bound to one pool.
//
// Additive: the guard, delegate, account, oracle and pool are not touched.
// Salts are named after the migrator wasm and the guard, so a new build or a
// new guard gets a new instance and an existing one is reused.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Operation } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { chain, contractIdFor, deployContract, explain, invokeOp, loadKey, loadState, log, ROOT, saltFor, saveState, sha256, sv, txLink, wasmExists } from "./lib/net.ts";

type MigratorConfig = { guard: string; pool: string; debt_asset: string };

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`missing ${what}`);
  return v;
}

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  const admin = need(loadKey("admin"), ".keys/admin.json");

  log("stellar contract build --package migrator");
  execFileSync("stellar", ["contract", "build", "--package", "migrator"], { cwd: ROOT, stdio: "pipe" });
  const wasm = readFileSync(join(ROOT, "target", "wasm32v1-none", "release", "migrator.wasm"));
  const hash = sha256(wasm);
  const hex = hash.toString("hex");
  if (await wasmExists(hash)) log(`migrator wasm ${hex} is already on testnet`);
  else {
    const r = await invokeOp(admin, Operation.uploadContractWasm({ wasm }), "upload migrator");
    st.txs.upload_migrator = r.hash;
    log(`uploaded migrator ${hex} (${wasm.length} bytes): ${txLink(r.hash)}`);
  }
  st.wasm.migrator = hex;

  const deployFor = async (label: string, guard: string, pool: string, debt: string): Promise<{ id: string; hash?: string }> => {
    const salt = saltFor(st.runId, `migrator:${hex.slice(0, 8)}:${guard}`);
    const id = contractIdFor(admin.publicKey(), salt);
    const d = await deployContract(admin, hex, salt, [sv.addr(guard)], `deploy migrator (${label})`);
    if (d.hash) log(`deploy migrator (${label}): ${txLink(d.hash)}`);
    const cfg = await core.view<MigratorConfig>(chain, id, "config");
    if (cfg.guard !== guard || cfg.pool !== pool || cfg.debt_asset !== debt) {
      throw new Error(`migrator ${id} (${label}) config ${JSON.stringify(cfg)} does not match guard ${guard}, pool ${pool}, debt ${debt}`);
    }
    log(`migrator (${label}) ${id}: guard ${guard}, pool ${pool}, debt asset ${debt}`);
    return { id, hash: d.hash };
  };

  const demo = await deployFor("demo pool", need(st.contracts.guard, "contracts.guard"), need(st.contracts.pool, "contracts.pool"), need(st.assets.pusd?.sac, "assets.pusd"));
  st.contracts.migrator = demo.id;
  st.deployedWasm.migrator = hex;
  if (demo.hash) st.txs.deploy_migrator = demo.hash;

  const bp = st.blendTestnetPool;
  if (bp) {
    const t = await deployFor("Blend TestnetV2", bp.guard, bp.pool, bp.assets.USDC);
    bp.migrator = t.id;
    bp.deployedWasm.migrator = hex;
    if (t.hash) bp.txs.deploy_migrator = t.hash;
  }
  saveState(st);
  log("deployments/testnet.json updated");
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
