// Parachute keeper CLI.
//
//   npm run keeper -- --once     one pass over the protected accounts
//   npm run keeper -- --watch    a pass on every new ledger
//
// The rescue flow itself is in rescuer.ts.

import { ensureFreshPrices } from "../../scripts/lib/demo.ts";
import { accountExists, loadKey, loadState, log, server } from "../../scripts/lib/net.ts";
import { watchedAccounts } from "./accounts.ts";
import { Keeper } from "./rescuer.ts";

const PRICE_CHECK_EVERY_MS = 10 * 60 * 1000;

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const watch = process.argv.includes("--watch");
  if (once === watch) throw new Error("usage: npm run keeper -- --once | --watch");
  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json: run npm run setup:testnet first");
  const kp = loadKey("keeper");
  if (!kp || !(await accountExists(kp.publicKey()))) throw new Error("no funded .keys/keeper.json: run npm run setup:testnet");

  const k = new Keeper(st, kp);
  log(`keeper ${kp.publicKey()}`);
  await ensureFreshPrices(st, kp);
  await k.ensureTrustline();

  if (once) {
    await k.pass(watchedAccounts(st));
    return;
  }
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
        await k.pass(watchedAccounts(loadState() ?? st));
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
