// Demo oracle admin actions, signed with .keys/admin.json (the oracle's admin,
// set in its constructor; contracts/mocks/demo_oracle).
//
//   npm run oracle:upgrade         builds demo_oracle, uploads the wasm unless
//                                  that exact code is on testnet, and swaps the
//                                  deployed oracle's code in place with its
//                                  admin upgrade(hash). The pool fixes its
//                                  oracle address at creation, so the address
//                                  must stay. Records wasm.demo_oracle and
//                                  deployedWasm.demo_oracle in
//                                  deployments/testnet.json. Touches no other contract.
//                                  Then lists the assets set_price accepts
//                                  (set_assets: XLM and PUSD, the pool's
//                                  reserves) if the list differs.
//   npm run oracle:set-assets      only that last step.
//   npm run oracle:force-release   frees the active lock at once and puts its
//                                  holder in the 12-ledger cooldown
//                                  (force_release, admin only).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Operation, scValToNative } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { chain, explain, invoke, invokeOp, loadKey, loadState, log, ROOT, saveState, sha256, sv, txLink, wasmExists } from "./lib/net.ts";

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const st = loadState();
  if (!st?.contracts.demo_oracle) throw new Error("no deployments/testnet.json with a demo_oracle");
  const admin = loadKey("admin");
  if (!admin) throw new Error("no .keys/admin.json");
  if (admin.publicKey() !== st.accounts.admin) throw new Error(`.keys/admin.json is ${admin.publicKey()}, but this deployment's admin is ${st.accounts.admin}`);
  const oracle = st.contracts.demo_oracle;
  const deployedHash = async () => (await core.instanceWasm(chain, [oracle])).get(oracle);
  const setAssets = async () => {
    const r = await core.ensureOracleAssets(chain, st, admin);
    if (!r) log(`demo_oracle already lists ${core.oracleAssets(st).join(", ")}`);
  };

  if (cmd === "upgrade") {
    log("stellar contract build --package demo_oracle");
    execFileSync("stellar", ["contract", "build", "--package", "demo_oracle"], { cwd: ROOT, stdio: "pipe" });
    const wasm = readFileSync(join(ROOT, "target", "wasm32v1-none", "release", "demo_oracle.wasm"));
    const hash = sha256(wasm);
    const hex = hash.toString("hex");
    const sums = readFileSync(join(ROOT, "wasm", "SHA256SUMS"), "utf8");
    if (!sums.includes(`${hex}  target/wasm32v1-none/release/demo_oracle.wasm`)) throw new Error(`build ${hex} is not the demo_oracle hash in wasm/SHA256SUMS: run npm run verify:wasm -- --write and commit it first`);
    const before = await deployedHash();
    if (before === hex) {
      log(`demo_oracle ${oracle} already runs ${hex}`);
    } else {
      if (!(await wasmExists(hash))) {
        const r = await invokeOp(admin, Operation.uploadContractWasm({ wasm }), "upload demo_oracle");
        log(`uploaded ${hex} (${wasm.length} bytes): ${txLink(r.hash)}`);
      }
      const r = await invoke(admin, oracle, "upgrade", [sv.bytes(hash)]);
      const after = await deployedHash();
      if (after !== hex) throw new Error(`upgrade sent (${r.hash}) but the oracle runs ${after}`);
      log(`demo_oracle ${oracle} upgraded in place: ${before?.slice(0, 8)} -> ${hex.slice(0, 8)}, tx ${r.hash}`);
      log(txLink(r.hash));
    }
    st.wasm.demo_oracle = hex;
    st.deployedWasm.demo_oracle = hex;
    saveState(st);
    await setAssets();
    return;
  }
  if (cmd === "set-assets") {
    await setAssets();
    return;
  }
  if (cmd === "force-release") {
    const lock = await core.lockStatus(chain, st, admin.publicKey());
    if (!lock) {
      log("the demo oracle is not locked: nothing to release");
      return;
    }
    log(`lock held by ${lock.holder} until ledger ${lock.expiresLedger} (hold since ${lock.since})`);
    const r = await invoke(admin, oracle, "force_release", []);
    const freed = r.ret ? (scValToNative(r.ret) as string | null) : null;
    log(`force_release freed ${freed ?? "nothing (the lock had just expired)"}: ${txLink(r.hash)}`);
    return;
  }
  throw new Error("usage: node scripts/oracle-admin.ts upgrade|set-assets|force-release");
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
