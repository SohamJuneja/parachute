// npm run drill:keeper -- [--keeper G...] [--keys DIR] [--trigger URL]
//
// Rescue drill for a running keeper (the public keeper on its VM, a CLI
// keeper, or the keeper Worker): proves it finds a new protected account on
// its own and rescues it. Sends testnet transactions with the admin and
// user_owner keys from --keys (default .keys/):
//   1. under the shared oracle lock, set XLM to $0.30;
//   2. open one protected account as npm run demo does (10,000 XLM supplied,
//      1,710 PUSD borrowed, 400 kept; trigger 1.05, target 1.15, cap 500);
//   3. set XLM to $0.245 (HF about 1.02, under the trigger);
//   4. wait for the guard's "rescue" event for that account (RescueEvent,
//      topics ["rescue", account, keeper]; read with rescueHistory, the same
//      reader /protect uses) and check its keeper topic is --keeper (default:
//      deployments/public-keeper.json).
// It always sets XLM back to $0.30 and releases the lock. The lock holds the
// oracle for every other user while the drill runs, and any other protected
// account under its trigger at $0.245 is rescued too.
// --trigger fetches a URL before each wait, e.g. a local wrangler dev cron run
// (http://127.0.0.1:8787/cdn-cgi/local/scheduled,
// https://developers.cloudflare.com/workers/configuration/cron-triggers/).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { chain, explain, loadState, log, read, REQ, request, ROOT, S7, saltFor, sv, txLink } from "./lib/net.ts";

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const keysDir = arg("--keys") ?? join(ROOT, ".keys");
const trigger = arg("--trigger");
const expected = arg("--keeper") ?? (JSON.parse(readFileSync(join(ROOT, "deployments", "public-keeper.json"), "utf8")) as { keeper: string }).keeper;
const WAIT_S = Number(process.env.DRILL_WAIT_S ?? 300);

const key = (n: string): Keypair => {
  const f = join(keysDir, `${n}.json`);
  if (!existsSync(f)) throw new Error(`missing ${f}`);
  return Keypair.fromSecret((JSON.parse(readFileSync(f, "utf8")) as { secret: string }).secret);
};

async function main(): Promise<void> {
  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json");
  const admin = key("admin");
  const owner = key("user_owner");
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  log(`drill for keeper ${expected}`);

  const lock = new core.OracleLock(chain, st, admin, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  await lock.acquire();
  log("took the oracle lock");
  const setXlm = async (price: string) => {
    await lock.renew();
    const r = await core.setPrice(chain, st, admin, XLM, core.parse7(price));
    log(`XLM -> $${price}: ${txLink(r.hash)}`);
  };
  try {
    await setXlm("0.30");
    await core.setPrice(chain, st, admin, PUSD, core.PUSD_PRICE);
    const dep = await core.deployContract(chain, owner, st.wasm.account!, saltFor(st.runId, `keeper-drill:${Date.now().toString(36)}`), [sv.addr(owner.publicKey()), sv.addr(st.contracts.rescue_delegate!)], "deploy drill account");
    const acct = dep.id;
    log(`drill account ${acct}`);
    await chain.server.fundAddress(acct);
    const sign = () => ({ owners: { [acct]: owner.publicKey() } });
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, 10_000n * S7)])], sign());
    await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, 1_710n * S7)])], sign());
    await core.invoke(chain, owner, PUSD, "transfer", [sv.addr(acct), sv.addr(owner.publicKey()), sv.i128(1_310n * S7)], sign());
    await core.invoke(chain, owner, st.contracts.guard!, "register", [sv.addr(acct), sv.i128(10_500_000n), sv.i128(11_500_000n), sv.i128(500n * S7)], sign());
    log("opened: 10,000 XLM supplied, 1,710 PUSD borrowed, 400 kept, registered (trigger 1.05, target 1.15, cap 500)");

    const from = (await chain.server.getLatestLedger()).sequence;
    await setXlm("0.245");
    const t0 = Date.now();
    let renewed = Date.now();
    while (Date.now() - t0 < WAIT_S * 1000) {
      if (trigger) await fetch(trigger).catch((e) => log(`trigger failed: ${explain(e)}`));
      await new Promise((r) => setTimeout(r, 10_000));
      if (Date.now() - renewed > 60_000) {
        await lock.renew();
        renewed = Date.now();
      }
      const { lines } = await core.rescueHistory(chain, st, acct, from);
      const r = lines.at(-1);
      if (r) {
        log(`RESCUED ${Math.round((Date.now() - t0) / 1000)} s after the drop by keeper ${r.keeper}: HF ${core.fmt7(r.hfBefore)} -> ${core.fmt7(r.hfAfter)}, repaid ${core.fmt7(r.repaid)} PUSD, fee ${core.fmt7(r.fee)} PUSD`);
        log(`tx ${txLink(r.hash)}`);
        if (r.keeper !== expected) throw new Error(`rescued by ${r.keeper}, not the expected keeper ${expected}`);
        log("the expected keeper made the rescue");
        return;
      }
      const hf = await read<bigint>(admin.publicKey(), st.contracts.guard!, "health", [sv.addr(acct)]).catch(() => undefined);
      log(`not rescued yet (${Math.round((Date.now() - t0) / 1000)} s, HF ${hf === undefined ? "?" : core.fmt7(hf)})`);
    }
    throw new Error(`no rescue of ${acct} within ${WAIT_S} s`);
  } finally {
    try {
      await setXlm("0.30");
    } catch (e) {
      log(`could not restore XLM $0.30: ${explain(e)}`);
    }
    try {
      await lock.release();
      log("released the oracle lock");
    } catch (e) {
      log(`could not release the oracle lock (it expires by itself at ledger ${lock.expiresLedger}): ${explain(e)}`);
    }
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
