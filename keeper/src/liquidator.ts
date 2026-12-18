// Liquidator CLI.
//
//   npm run liquidator -- --watch    a pass on every new ledger
//   npm run liquidator -- --once     one pass
//
// Watches every account in deployments/testnet.json without a rescue delegate
// (the twin, and the latest demo twin). MIN_PROFIT_USD (default 0.50) sets the
// fill threshold. The logic is in liquidation.ts.

import { ensureFreshPrices } from "../../scripts/lib/demo.ts";
import { accountExists, loadKey, loadState, log, server } from "../../scripts/lib/net.ts";
import { usd } from "./auction.ts";
import { watchedAccounts } from "./accounts.ts";
import { Liquidator, minProfitFromEnv } from "./liquidation.ts";

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const watch = process.argv.includes("--watch");
  if (once === watch) throw new Error("usage: npm run liquidator -- --once | --watch");
  const st = loadState();
  if (!st?.contracts.pool) throw new Error("no deployments/testnet.json: run npm run setup:testnet first");
  const kp = loadKey("liquidator");
  if (!kp || !(await accountExists(kp.publicKey()))) throw new Error("no funded .keys/liquidator.json: run npm run setup:testnet");

  const liq = new Liquidator(st, kp, minProfitFromEnv());
  log(`liquidator ${kp.publicKey()}, MIN_PROFIT_USD ${usd(liq.minProfit)}`);
  await ensureFreshPrices(st, kp);

  if (once) {
    await liq.pass(watchedAccounts(st));
    return;
  }
  let last = 0;
  for (;;) {
    try {
      const seq = (await server.getLatestLedger()).sequence;
      if (seq > last) {
        last = seq;
        await liq.pass(watchedAccounts(loadState() ?? st));
      }
    } catch (e) {
      log(`pass failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
