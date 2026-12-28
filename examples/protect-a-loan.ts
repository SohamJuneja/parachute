// npm run example:protect
//
// A wallet adding Parachute protection to a Blend loan, on testnet, with the
// same packages/core functions the /protect page uses. A fresh key funded by
// friendbot plays the user's wallet; in a real wallet, replace `tx.sign(user)`
// with your wallet's signTransaction. Every step is one transaction the user
// signs once. docs/integrate.md walks through each call.

import { readFileSync } from "node:fs";
import { Keypair, Networks, type Transaction } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";

const st = core.mergeDeployment(JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8")));
const chain = core.makeChain({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.TESTNET, explorer: "https://stellar.expert/explorer/testnet" });
const user = Keypair.random();
const me = user.publicKey();

/** Prepare (simulate, add the account owner's auth), sign once, submit, print the link. */
async function send(plan: core.Plan): Promise<void> {
  const b = plan.build;
  const tx: Transaction = b.kind === "soroban" ? await core.prepareOp(chain, me, b.op, plan.title, core.planOpts(b)) : await core.prepareClassic(chain, me, b.ops);
  tx.sign(user);
  const sent = await core.sendAndPoll(chain, tx, plan.title);
  console.log(`${plan.title}: ${core.txLink(chain, sent.hash)}`);
}

async function status(acct: string): Promise<void> {
  const l = await core.readLoan(chain, st, acct);
  const c = l.config;
  console.log(
    `  HF ${core.fmtHf(l.hf)}, debt ${core.fmtAmount(l.debtPusd)} PUSD, reserve ${core.fmtAmount(l.reservePusd)} PUSD, ` +
      (c ? `trigger ${core.fmtHf(c.trigger)}, target ${core.fmtHf(c.target)}, cap ${core.fmtAmount(c.cap)} PUSD` : "not registered") +
      `, ${l.paused ? "PAUSED" : "protection on"}`,
  );
}

async function main(): Promise<void> {
  await chain.server.fundAddress(me); // friendbot: 10,000 testnet XLM
  console.log(`user wallet ${me} (friendbot)`);

  // ---- the integration, about 20 lines ----
  const acct = core.protectAccountId(chain, me, 0); // deterministic: the same wallet finds it again
  await send(core.deployPlan(st, me, 0)); // 1. deploy the user's Parachute account
  const collateral = 5_000n * core.S7;
  await send(core.fundPlan(st, me, acct, collateral)); // move the XLM collateral into it
  await core.ensureFreshPrices(chain, st, user); // demo oracle only: re-stamp a stale price
  const m = await core.readMarketView(chain, st);
  const borrow = core.borrowFor(collateral, core.DEFAULTS.openHf, m); // HF about 1.25
  await send(core.openPlan(st, me, acct, collateral, borrow, core.DEFAULTS.openHf)); // 2. open the loan inside the account
  const reserve = (borrow / 4n / core.S7) * core.S7; // 3. keep a quarter of the borrow as the reserve
  await send(core.trustlinePlan(st)); // the wallet can now hold PUSD
  await send(core.withdrawPlan(st, me, acct, borrow - reserve)); // the rest goes to the user
  const settings = { trigger: core.DEFAULTS.trigger, target: core.DEFAULTS.target, cap: reserve };
  await send(core.registerPlan(st, me, acct, settings, false)); // 4. register: trigger 1.05, target 1.15
  await status(acct); // 5. read status
  await send(core.pausePlan(st, me, acct, true)); // 6. pause
  await status(acct);
  await send(core.pausePlan(st, me, acct, false)); // and resume
  await status(acct);
  // ---- end ----

  console.log(`account ${chain.explorer}/contract/${acct}`);
}

main().catch((e) => {
  console.error(core.describeError(e, new core.ErrorNamer(st)));
  process.exit(1);
});
