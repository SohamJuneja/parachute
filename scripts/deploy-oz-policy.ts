// npm run deploy:oz-policy
//
// Deploys the Parachute policy for OpenZeppelin smart accounts (contracts/oz/policy), one per guard
// pair: the demo pool's rescue delegate (contracts.oz_policy) and Blend TestnetV2's
// (blendTestnetPool.oz_policy). The policy's constructor reads the pool and debt asset from its
// delegate's config (contracts/oz/policy/src/lib.rs), so each instance is bound to one pool. Also
// uploads OZ's multisig example account wasm (contracts/oz/account), so drill:oz and /protect can
// deploy accounts from its hash.
//
// It deploys the committed wasm in contracts/oz/wasm after checking it against wasm/SHA256SUMS;
// `npm run verify:wasm` checks that a fresh build gives the same bytes.
//
// Additive: the guard, delegate, account, oracle and pool are not touched. The policy has no admin,
// so any key can deploy it: this uses .keys/oz_deployer.json (made and friendbot-funded on first
// run). Salts are named after the policy wasm and the delegate, so a new build or a new delegate gets
// a new instance and an existing one is reused.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Operation } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { accountExists, chain, contractIdFor, createKey, deployContract, explain, invokeOp, loadKey, loadState, log, ROOT, saltFor, saveState, server, sha256, sv, txLink, wasmExists } from "./lib/net.ts";

type PolicyConfig = { delegate: string; pool: string; debt_asset: string };

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`missing ${what}`);
  return v;
}

/** The committed wasm, checked against its wasm/SHA256SUMS line. */
function pinnedWasm(crate: string): { wasm: Buffer; hex: string } {
  const wasm = readFileSync(join(ROOT, "contracts", "oz", "wasm", `${crate}.wasm`));
  const hex = sha256(wasm).toString("hex");
  const sums = readFileSync(join(ROOT, "wasm", "SHA256SUMS"), "utf8");
  const want = new RegExp(`^([0-9a-f]{64})  contracts/oz/target/wasm32v1-none/release/${crate}\\.wasm$`, "m").exec(sums)?.[1];
  if (want !== hex) throw new Error(`contracts/oz/wasm/${crate}.wasm is ${hex}, wasm/SHA256SUMS says ${want ?? "nothing"}: run npm run verify:wasm`);
  return { wasm, hex };
}

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  const deployer = loadKey("oz_deployer") ?? createKey("oz_deployer");
  if (!(await accountExists(deployer.publicKey()))) {
    log(`friendbot: funding the deployer ${deployer.publicKey()}`);
    await server.fundAddress(deployer.publicKey());
  }
  const oz = (st.oz ??= { release: core.OZ_RELEASE, deployer: deployer.publicKey(), txs: {} });
  oz.release = core.OZ_RELEASE;
  oz.deployer = deployer.publicKey();

  const upload = async (crate: string, key: string): Promise<string> => {
    const { wasm, hex } = pinnedWasm(crate);
    if (await wasmExists(Buffer.from(hex, "hex"))) log(`${crate} wasm ${hex} is already on testnet`);
    else {
      const r = await invokeOp(deployer, Operation.uploadContractWasm({ wasm }), `upload ${crate}`);
      oz.txs[`upload_${key}`] = r.hash;
      log(`uploaded ${crate} ${hex} (${wasm.length} bytes): ${txLink(r.hash)}`);
    }
    st.wasm[key] = hex;
    return hex;
  };
  await upload("oz_account", "oz_account");
  const hex = await upload("parachute_policy", "oz_policy");

  const deployFor = async (label: string, delegate: string, pool: string, debt: string): Promise<{ id: string; hash?: string }> => {
    const salt = saltFor(st.runId, `oz_policy:${hex.slice(0, 8)}:${delegate}`);
    const id = contractIdFor(deployer.publicKey(), salt);
    const d = await deployContract(deployer, hex, salt, [sv.addr(delegate)], `deploy oz_policy (${label})`);
    if (d.hash) log(`deploy oz_policy (${label}): ${txLink(d.hash)}`);
    const cfg = await core.view<PolicyConfig>(chain, id, "config");
    if (cfg.delegate !== delegate || cfg.pool !== pool || cfg.debt_asset !== debt) {
      throw new Error(`oz_policy ${id} (${label}) config ${JSON.stringify(cfg)} does not match delegate ${delegate}, pool ${pool}, debt ${debt}`);
    }
    log(`oz_policy (${label}) ${id}: delegate ${delegate}, pool ${pool}, debt asset ${debt}`);
    return { id, hash: d.hash };
  };

  const demo = await deployFor("demo pool", need(st.contracts.rescue_delegate, "contracts.rescue_delegate"), need(st.contracts.pool, "contracts.pool"), need(st.assets.pusd?.sac, "assets.pusd"));
  st.contracts.oz_policy = demo.id;
  st.deployedWasm.oz_policy = hex;
  if (demo.hash) oz.txs.deploy_oz_policy = demo.hash;

  const bp = st.blendTestnetPool;
  if (bp) {
    const t = await deployFor("Blend TestnetV2", bp.rescue_delegate, bp.pool, bp.assets.USDC);
    bp.oz_policy = t.id;
    bp.deployedWasm.oz_policy = hex;
    if (t.hash) bp.txs.deploy_oz_policy = t.hash;
  }
  saveState(st);
  log("deployments/testnet.json updated");
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
