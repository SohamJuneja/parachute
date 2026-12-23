// npm run upload:wasm -- account [guard ...]
//
// Builds the named contract crates, uploads each wasm to testnet unless that
// exact code is already there, and records its hash in deployments/testnet.json
// (`wasm.<name>`). It deploys nothing and touches no deployed contract: use it
// for contracts that are deployed per user from the recorded hash, such as the
// account (web/src/protect and the demos deploy accounts from `wasm.account`).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Operation } from "@stellar/stellar-sdk";
import { explain, invokeOp, loadKey, loadState, log, ROOT, saveState, sha256, txLink, wasmExists } from "./lib/net.ts";

async function main(): Promise<void> {
  const names = process.argv.slice(2);
  if (!names.length) throw new Error("usage: npm run upload:wasm -- <crate> [<crate> ...], e.g. account");
  const st = loadState();
  if (!st) throw new Error("no deployments/testnet.json: run npm run setup:testnet first");
  const admin = loadKey("admin");
  if (!admin) throw new Error("no .keys/admin.json");

  for (const name of names) {
    log(`stellar contract build --package ${name}`);
    execFileSync("stellar", ["contract", "build", "--package", name], { cwd: ROOT, stdio: "pipe" });
    const wasm = readFileSync(join(ROOT, "target", "wasm32v1-none", "release", `${name}.wasm`));
    const hash = sha256(wasm);
    const hex = hash.toString("hex");
    if (await wasmExists(hash)) {
      log(`${name}: ${hex} is already on testnet`);
    } else {
      const r = await invokeOp(admin, Operation.uploadContractWasm({ wasm }), `upload ${name}`);
      log(`${name}: uploaded ${hex} (${wasm.length} bytes): ${txLink(r.hash)}`);
    }
    const before = st.wasm[name];
    st.wasm[name] = hex;
    log(`${name}: wasm.${name} ${before === hex ? "unchanged" : `${before ?? "(none)"} -> ${hex}`}`);
  }
  saveState(st);
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
