// Parachute keeper CLI. Anyone can run one: the guard pays whichever keeper
// lands a rescue first, so a keeper needs no permission, only a funded key.
//
//   npm run keeper -- --once     one run
//   npm run keeper -- --watch    a run on every new ledger
//
// A run (packages/core/src/keeper-run.ts) is the same as the public keeper
// Worker's (keeper-worker/): it discovers every account registered with the
// guard from pool and guard events, health-checks them, and rescues any under
// its trigger, skipping a rescue whose fee is worth less than 1.5x its network
// fee (the one rule, packages/core/src/economics.ts rescueWorth).
//
// Key: KEEPER_SECRET, else .keys/keeper.json (npm run setup:testnet writes it).
// Memory: .keeper/state.json (gitignored), the CLI's stand-in for the Worker's KV.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { type KV, poolViews, runAll } from "../../packages/core/src/keeper-run.ts";
import { ensureFreshPrices } from "../../scripts/lib/demo.ts";
import { accountExists, explain, loadKey, loadState, log, ROOT, server } from "../../scripts/lib/net.ts";

const PRICE_CHECK_EVERY_MS = 10 * 60 * 1000;
const STATE_FILE = join(ROOT, ".keeper", "state.json");

const fileKv: KV = {
  async get(key) {
    if (!existsSync(STATE_FILE)) return null;
    return (JSON.parse(readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>)[key] ?? null;
  },
  async put(key, value) {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    const all = existsSync(STATE_FILE) ? (JSON.parse(readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>) : {};
    all[key] = JSON.parse(value);
    writeFileSync(STATE_FILE, JSON.stringify(all, null, 2) + "\n");
  },
};

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const watch = process.argv.includes("--watch");
  if (once === watch) throw new Error("usage: npm run keeper -- --once | --watch");
  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json");
  const kp = process.env.KEEPER_SECRET ? Keypair.fromSecret(process.env.KEEPER_SECRET) : loadKey("keeper");
  if (!kp) throw new Error("no keeper key: set KEEPER_SECRET to a funded testnet secret, or run npm run setup:testnet");
  if (!(await accountExists(kp.publicKey()))) throw new Error(`keeper ${kp.publicKey()} is not funded: https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  log(`keeper ${kp.publicKey()} for guard ${st.contracts.guard}`);
  await ensureFreshPrices(st, kp);

  const opts = {
    // No Workers limits here: every account is checked every run.
    subrequestBudget: Number(process.env.SUBREQUEST_BUDGET ?? "10000"),
    writeMinIntervalS: 0,
    log,
  };
  const run = async () => {
    for (const { view, state: s } of await runAll(poolViews(loadState() ?? st), fileKv, kp.secret(), opts)) {
      const x = s.status;
      log(`[${view.name}] watching ${x.watched} (checked ${x.checked}), ${x.belowTrigger} under the trigger, ${x.rescuesDone} rescues by this keeper so far${x.lastRunOk ? "" : `; error: ${x.lastError?.message}`}`);
    }
  };
  if (once) return run();

  let last = 0;
  let lastPriceCheck = Date.now();
  for (;;) {
    try {
      const seq = (await server.getLatestLedger()).sequence;
      if (seq > last) {
        last = seq;
        if (Date.now() - lastPriceCheck > PRICE_CHECK_EVERY_MS) {
          await ensureFreshPrices(st, kp);
          lastPriceCheck = Date.now();
        }
        await run();
      }
    } catch (e) {
      log(`run failed: ${explain(e)}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
