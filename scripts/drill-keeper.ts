// npm run drill:keeper -- [--keeper G...] [--trigger URL] [--pool blend]
//
// Rescue drill for a running keeper (the public keeper on its VM, a CLI
// keeper, or the keeper Worker): proves it finds a new protected account on
// its own and rescues it. Needs no keys: a throwaway key funded by friendbot
// owns the drill account and holds the oracle lock (set_price is open to any
// caller while the oracle is unlocked, and to the holder while it is locked:
// contracts/mocks/demo_oracle/src/lib.rs set_price). A key of its own also
// keeps it from sharing a lock with another run signed by the same key.
//   1. under the shared oracle lock, set XLM to $0.30;
//   2. open one protected account (10,000 XLM supplied, 1,710 PUSD borrowed
//      and kept as the reserve; trigger 1.05, target 1.15, cap 500);
//   3. set XLM to $0.245 (HF about 1.02, under the trigger) and release the
//      lock: while a run holds the lock the public keeper leaves that run's
//      loans to it (keeper-state.ts lockDeferral), and this drill wants the
//      keeper to act alone;
//   4. wait for the guard's "rescue" event for that account (RescueEvent,
//      topics ["rescue", account, keeper]; read with rescueHistory, the same
//      reader /protect uses) and check its keeper topic is --keeper, or, with
//      no --keeper, any keeper in deployments/public-keeper.json; print which
//      one landed it. deploy/azure/drill-failover.sh stops one public keeper
//      and passes the other as --keeper.
// Then, if nobody else has taken the oracle's lock meanwhile, it sets XLM back
// to $0.30 under a fresh lock (also on failure). Any other protected account
// under its trigger at $0.245 is rescued too.
// --pool blend: the same on Blend's own TestnetV2 pool (deployments/testnet.json
// blendTestnetPool), whose oracle is a fixed-price mock with admin-only setters
// (drill-blend-pool.ts header). No lock and no price drop: the account supplies
// 2,000 XLM and borrows USDC to HF just under 1.04, under its 1.05 trigger,
// keeps the USDC as the reserve and registers (cap 500).
// --trigger fetches a URL before each wait, e.g. a local wrangler dev cron run
// (http://127.0.0.1:8787/cdn-cgi/local/scheduled,
// https://developers.cloudflare.com/workers/configuration/cron-triggers/).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { poolViews } from "../packages/core/src/keeper-run.ts";
import { chain, explain, loadState, log, read, REQ, request, ROOT, S7, saltFor, sv, txLink } from "./lib/net.ts";

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const trigger = arg("--trigger");
const blend = arg("--pool") === "blend";
const listed = core.publicKeepers(JSON.parse(readFileSync(join(ROOT, "deployments", "public-keeper.json"), "utf8")));
/** The keepers whose rescue passes the drill: --keeper, or every public keeper. */
const expected = arg("--keeper") ? [arg("--keeper")!] : listed.map((k) => k.keeper);
const who = (g: string): string => (core.keeperLabel(listed, g) ? `${core.keeperLabel(listed, g)} (${g})` : g);
const WAIT_S = Number(process.env.DRILL_WAIT_S ?? 300);

async function main(): Promise<void> {
  const st0 = loadState();
  if (!st0?.contracts.guard) throw new Error("no deployments/testnet.json");
  const view = poolViews(st0).find((v) => v.name === (blend ? "Blend TestnetV2" : "demo pool"));
  if (!view) throw new Error(blend ? "no blendTestnetPool in deployments/testnet.json" : "no demo pool");
  const st = view.st;
  const debt = st.assets.pusd!.code;
  const helper = Keypair.random();
  await chain.server.fundAddress(helper.publicKey());
  const admin = helper;
  const owner = helper;
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  log(`${view.name}: drill for ${expected.map(who).join(" or ")}; drill key ${helper.publicKey()} (friendbot)`);

  const lock = new core.OracleLock(chain, st, admin, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  const setXlm = async (price: string) => {
    await lock.renew();
    const r = await core.setPrice(chain, st, admin, XLM, core.parse7(price));
    log(`XLM -> $${price}: ${txLink(r.hash)}`);
  };
  let dropped = false;
  try {
    if (!blend) {
      await lock.acquire();
      log("took the oracle lock");
      await setXlm("0.30");
      await core.setPrice(chain, st, admin, PUSD, core.PUSD_PRICE);
    }
    const dep = await core.deployContract(chain, owner, st.wasm.account!, saltFor(st.runId, `keeper-drill:${Date.now().toString(36)}`), [sv.addr(owner.publicKey()), sv.addr(st.contracts.rescue_delegate!)], "deploy drill account");
    const acct = dep.id;
    log(`drill account ${acct}${dep.hash ? `: ${txLink(dep.hash)}` : ""}`);
    await chain.server.fundAddress(acct);
    const sign = () => ({ owners: { [acct]: owner.publicKey() } });
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    const sent = (label: string, r: { hash: string }) => log(`  ${label}: ${txLink(r.hash)}`);
    const supply = (blend ? 2_000n : 10_000n) * S7;
    // TestnetV2: whole USDC to HF 1.04, then one more so the HF lands just under it
    const borrow = blend ? core.borrowFor(supply, 10_400_000n, await core.readMarketView(chain, st)) + S7 : 1_710n * S7;
    sent(`supply ${core.fmt7(supply)} XLM`, await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, supply)])], sign()));
    sent(`borrow ${core.fmt7(borrow)} ${debt}`, await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, borrow)])], sign()));
    const from = (await chain.server.getLatestLedger()).sequence;
    sent("guard.register", await core.invoke(chain, owner, st.contracts.guard!, "register", [sv.addr(acct), sv.i128(10_500_000n), sv.i128(11_500_000n), sv.i128(500n * S7)], sign()));
    log(`opened: ${core.fmt7(supply)} XLM supplied, ${core.fmt7(borrow)} ${debt} borrowed and kept as the reserve, registered (trigger 1.05, target 1.15, cap 500)`);

    if (blend) {
      const hf = await read<bigint>(admin.publicKey(), st.contracts.guard!, "health", [sv.addr(acct)]);
      log(`no price drop on ${view.name} (fixed oracle): HF ${core.fmt7(hf)} is already under the trigger`);
    } else {
      await setXlm("0.245");
      dropped = true;
      await lock.release();
      log("released the oracle lock: the keeper is on its own now");
    }
    const t0 = Date.now();
    while (Date.now() - t0 < WAIT_S * 1000) {
      if (trigger) await fetch(trigger).catch((e) => log(`trigger failed: ${explain(e)}`));
      await new Promise((r) => setTimeout(r, 10_000));
      const { lines } = await core.rescueHistory(chain, st, acct, from);
      const r = lines.at(-1);
      if (r) {
        log(`RESCUED ${Math.round((Date.now() - t0) / 1000)} s after ${blend ? "registration" : "the drop"} by ${who(r.keeper)}: HF ${core.fmt7(r.hfBefore)} -> ${core.fmt7(r.hfAfter)}, ${r.repaid !== undefined ? `repaid ${core.fmt7(r.repaid)}` : `amount sent ${core.fmt7(r.sent)}`} ${debt}, fee ${core.fmt7(r.fee)} ${debt}`);
        log(`tx ${txLink(r.hash)}`);
        if (!expected.includes(r.keeper)) throw new Error(`rescued by ${who(r.keeper)}, not by ${expected.map(who).join(" or ")}`);
        log(`the expected keeper made the rescue: ${who(r.keeper)}`);
        return;
      }
      const hf = await read<bigint>(admin.publicKey(), st.contracts.guard!, "health", [sv.addr(acct)]).catch(() => undefined);
      log(`not rescued yet (${Math.round((Date.now() - t0) / 1000)} s, HF ${hf === undefined ? "?" : core.fmt7(hf)})`);
    }
    throw new Error(`no rescue of ${acct} within ${WAIT_S} s`);
  } finally {
    if (!blend) {
      try {
        const cur = await core.lockStatus(chain, st, admin.publicKey());
        if (cur && cur.holder !== admin.publicKey()) {
          log(`${cur.holder} holds the oracle lock now: leaving the price to that run`);
        } else if (dropped || cur) {
          if (!cur) await lock.acquire();
          await setXlm("0.30");
          await lock.release();
          log("released the oracle lock");
        }
      } catch (e) {
        log(`could not restore XLM $0.30 (a held lock expires by itself within 60 ledgers): ${explain(e)}`);
      }
    }
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
