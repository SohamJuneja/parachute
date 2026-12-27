// npm run break: every "Try to break it" attack (packages/core/src/attacks.ts)
// against the live targets in deployments/break-targets.json, the same way
// web/break/ runs them. A throwaway attacker key is made here and funded by
// friendbot; each attack is built and simulated only, never signed or sent.
//
//   npm run break              all attacks
//   npm run break -- 4a 6b     only these
//
// Exits non-zero when any attack is not refused with its expected error, as
// the simulation's diagnostic events show it.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { chain, loadState, log, ROOT } from "./lib/net.ts";

async function main(): Promise<void> {
  const st = loadState();
  if (!st) throw new Error("no deployments/testnet.json");
  const targets = JSON.parse(readFileSync(join(ROOT, "deployments", "break-targets.json"), "utf8")) as core.BreakTargets;
  const attacker = Keypair.random();
  await chain.server.fundAddress(attacker.publicKey());
  log(`attacker ${attacker.publicKey()} (throwaway, funded by friendbot; nothing is signed or sent)`);
  const breaker = new core.Breaker(chain, st, targets, attacker.publicKey());
  const want = process.argv.slice(2);
  const list = core.ATTACKS.filter((a) => want.length === 0 || want.includes(a.id));
  let bad = 0;
  for (const a of list) {
    const r = await breaker.run(a.id);
    const mark = r.ok ? "the chain showed the expected error" : "NOT SHOWN";
    if (!r.ok) bad++;
    console.log(`\n${a.id}. ${a.title}: ${mark}`);
    console.log(`   headline: ${r.headline.tag}: ${r.headline.error}`);
    console.log(`   call:     ${r.call}`);
    console.log(`   auth:     ${r.auth}`);
    console.log(`   chain:    ${r.outcome.raw}`);
    console.log(`   events:   ${r.events}`);
    if (r.unshown) console.log(`   note:     ${r.unshown}`);
    console.log(`   expected: ${core.expectText(r.expected)} ${r.expected.kind === "host" ? `naming the ${r.expectedFrom.role} as unauthorized` : `from the ${r.expectedFrom.role}`}  ${core.refText(r.ref)}${a.also ? `, ${a.also.map(core.refText).join(", ")}` : ""}`);
    // The why sentence explains the expected refusal: printed only when the chain showed it.
    if (r.ok) console.log(`   why:      ${r.why}`);
    if (a.next) console.log(`   next:     ${core.expectText(a.next.expect)} ${core.refText(a.next.ref)}: ${a.next.text}`);
  }
  console.log(`\n${list.length - bad} of ${list.length} refused with the expected error shown in the diagnostic events`);
  if (bad) process.exit(1);
}

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
