// One keeper run in Node, outside wrangler, against the network in
// deployments/testnet.json: the same runOnce as the Worker, with a file in
// keeper-worker/.wrangler/ (gitignored) standing in for KV. Prints the
// process CPU time of the run, an upper bound on the Worker's CPU time
// (Node startup is excluded, JIT warm-up is not).
//
//   node keeper-worker/scripts/run-local.ts            (key from .keys/public_keeper.json)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StaticDeployment } from "../../packages/core/src/deployment.ts";
import { type KV, runOnce } from "../../packages/core/src/keeper-run.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const st = JSON.parse(readFileSync(join(root, "deployments", "testnet.json"), "utf8")) as StaticDeployment;
const keyFile = join(root, ".keys", "public_keeper.json");
const secret = process.env.KEEPER_SECRET ?? (existsSync(keyFile) ? (JSON.parse(readFileSync(keyFile, "utf8")) as { secret: string }).secret : undefined);
if (!secret) throw new Error(`no keeper key: set KEEPER_SECRET or create ${keyFile}`);

const kvFile = join(root, "keeper-worker", ".wrangler", "run-local-kv.json");
const kv: KV = {
  async get(key) {
    if (!existsSync(kvFile)) return null;
    return (JSON.parse(readFileSync(kvFile, "utf8")) as Record<string, unknown>)[key] ?? null;
  },
  async put(key, value) {
    mkdirSync(dirname(kvFile), { recursive: true });
    const all = existsSync(kvFile) ? (JSON.parse(readFileSync(kvFile, "utf8")) as Record<string, unknown>) : {};
    all[key] = JSON.parse(value);
    writeFileSync(kvFile, JSON.stringify(all, null, 2));
  },
};

const cpu0 = process.cpuUsage();
const t0 = Date.now();
const s = await runOnce(st, kv, secret, {
  subrequestBudget: Number(process.env.SUBREQUEST_BUDGET ?? "45"),
  writeMinIntervalS: 0,
  minFeeMultipleBps: BigInt(process.env.MIN_FEE_MULTIPLE_BPS ?? "15000"),
  log: (m) => console.log(`[run] ${m}`),
});
const cpu = process.cpuUsage(cpu0);
console.log(JSON.stringify({ ...s.status, accounts: s.status.accounts.length }, null, 2));
console.log(`wall ${Date.now() - t0} ms, process CPU ${((cpu.user + cpu.system) / 1000).toFixed(1)} ms`);
