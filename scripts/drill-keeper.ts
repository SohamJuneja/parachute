// npm run drill:keeper -- [--keeper G...] [--trigger URL] [--pool blend] [--alerts-chat <Telegram chat id>]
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
// 1,200 XLM and borrows USDC to HF just under 1.04, under its 1.05 trigger,
// keeps the USDC as the reserve and registers (cap 500). Blend's USDC there sits
// near its 95% max utilization (a borrow over it fails with InvalidUtilRate
// 1207), so before borrowing the drill reads the reserve's utilization and, above
// 90%, supplies the USDC Blend's testnet faucet gives the drill key (left in
// the pool), and refuses to borrow if the loan would still go over the max.
// After the rescue, and also when the drill fails, the account repays its
// debt from what is left of the reserve.
// --alerts-chat also drills the Telegram alerts (keeper/src/alerts-service.ts on
// the Italy North VM): once the account is registered, and before the price
// drop, it subscribes that chat to the drill account (deploy/azure/alerts-watch.sh,
// as /watch from the chat would). Once the price is back it reads the
// service's "alert sent" line for the rescue (UNIT=parachute-alerts
// deploy/azure/status.sh) and fails unless Telegram took the message within
// ALERT_LIMIT_S (30) of the rescue ledger's close. Needs az login and bash.
// Demo pool only: on TestnetV2 the loan is under its trigger as soon as it is
// registered, so the rescue could land before the chat is subscribed.
// --trigger fetches a URL before each wait, e.g. a local wrangler dev cron run
// (http://127.0.0.1:8787/cdn-cgi/local/scheduled,
// https://developers.cloudflare.com/workers/configuration/cron-triggers/).

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { poolViews } from "../packages/core/src/keeper-run.ts";
import { blendFaucet } from "./lib/blend-faucet.ts";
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
const alertsChat = arg("--alerts-chat");
if (alertsChat !== undefined && !/^-?\d{1,20}$/.test(alertsChat)) throw new Error("--alerts-chat takes a Telegram chat id (digits)");
/** TestnetV2: above this utilization of its USDC the drill supplies faucet USDC before borrowing (7 decimals; DRILL_TOP_UP_ABOVE_PCT, default 90). */
const TOP_UP_ABOVE_UTIL = BigInt(Math.round(Number(process.env.DRILL_TOP_UP_ABOVE_PCT ?? 90) * 1e5));
const pct = (u: bigint): string => `${(Number(u) / 1e5).toFixed(2)}%`;
/** "confirm the rescue alert arrives within 30 s" */
const ALERT_LIMIT_S = 30;

/** One deploy/azure script through bash; its output, or a throw with it. */
function azure(script: string, args: string[], env: Record<string, string> = {}): string {
  const r = spawnSync("bash", [join(ROOT, "deploy", "azure", script), ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) throw new Error(`${script} failed (${r.status}): ${out.slice(-800)}`);
  return out;
}

/** The alerts service's "alert sent" line for this rescue, read from its journal; waits up to 2 minutes for it. */
async function alertFor(hash: string): Promise<{ delayS: number; telegramDate: string; ledgerClosedAt: string; chat: string }> {
  for (let i = 0; i < 6; i++) {
    const out = azure("status.sh", ["20", hash], { UNIT: "parachute-alerts" });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes("alert sent") || !line.includes(hash)) continue;
      try {
        const j = JSON.parse(line.slice(line.indexOf("{")));
        if (j.kind === "rescued" && j.tx === hash && j.chat === alertsChat) return j;
      } catch {}
    }
    log(`no "alert sent" line for ${hash.slice(0, 8)} yet; reading the journal again in 20 s`);
    await new Promise((r) => setTimeout(r, 20_000));
  }
  throw new Error(`the alerts service logged no rescue alert for ${hash} to chat ${alertsChat}`);
}

async function main(): Promise<void> {
  if (alertsChat && blend) throw new Error("--alerts-chat needs the demo pool: on TestnetV2 the rescue can land before the chat is subscribed");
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

  /** TestnetV2: make sure the pool's USDC can take this borrow under its max utilization (see the header). */
  const roomToBorrow = async (borrow: bigint): Promise<void> => {
    let u = await core.reserveUtilization(chain, helper.publicKey(), pool, PUSD);
    log(`${debt} on ${view.name}: ${pct(u.util)} utilized (max ${pct(u.maxUtil)}), ${core.fmt7(u.borrowed)} borrowed of ${core.fmt7(u.supplied)} supplied`);
    if (u.util > TOP_UP_ABOVE_UTIL) {
      log(`  above ${pct(TOP_UP_ABOVE_UTIL)}: supplying the drill key's USDC from Blend's testnet faucet first`);
      log(`  Blend testnet faucet: ${txLink((await blendFaucet(helper)).hash)}`);
      const got = BigInt(await read<bigint>(helper.publicKey(), PUSD, "balance", [sv.addr(helper.publicKey())]));
      if (got <= 0n) throw new Error("the Blend faucet gave the drill key no USDC");
      const me3 = [sv.addr(helper.publicKey()), sv.addr(helper.publicKey()), sv.addr(helper.publicKey())];
      const r = await core.invoke(chain, helper, pool, "submit", [...me3, sv.vec([request(REQ.SUPPLY, PUSD, got)])], { readWrite: core.blendEmissionKeys(pool), cpuMarginPct: 15 });
      log(`  supply ${core.fmt7(got)} ${debt} from the drill key (left in the pool): ${txLink(r.hash)}`);
      u = await core.reserveUtilization(chain, helper.publicKey(), pool, PUSD);
      log(`  ${debt} now ${pct(u.util)} utilized`);
    }
    const after = core.utilizationOf(u.supplied, u.borrowed + borrow);
    if (after > u.maxUtil) throw new Error(`borrowing ${core.fmt7(borrow)} ${debt} would take it to ${pct(after)} utilized, over the pool's max ${pct(u.maxUtil)} (InvalidUtilRate 1207)`);
    log(`  the drill's borrow of ${core.fmt7(borrow)} ${debt} takes it to ${pct(after)}`);
  };

  const lock = new core.OracleLock(chain, st, admin, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  const setXlm = async (price: string) => {
    await lock.renew();
    const r = await core.setPrice(chain, st, admin, XLM, core.parse7(price));
    log(`XLM -> $${price}: ${txLink(r.hash)}`);
  };
  let dropped = false;
  let rescue: core.RescueLine | undefined;
  let cleanUp: (() => Promise<void>) | undefined;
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
    // the pool's emission entries read-write and an instruction margin, as in every rescue and migrate tx:
    // on a busy pool a submit right after another one (here the clean-up repay right after the rescue) is
    // otherwise refused outside its footprint (tx acf09178) or over its instructions (tx f98b223f)
    const sign = () => ({ owners: { [acct]: owner.publicKey() }, readWrite: core.blendEmissionKeys(pool), cpuMarginPct: 15 });
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    const sent = (label: string, r: { hash: string }) => log(`  ${label}: ${txLink(r.hash)}`);
    // TestnetV2 is Blend's shared pool and its USDC sits near the 95% utilization cap: a small loan, repaid after the rescue
    const supply = (blend ? 1_200n : 10_000n) * S7;
    // TestnetV2: whole USDC to HF 1.04, then one more so the HF lands just under it
    const borrow = blend ? core.borrowFor(supply, 10_400_000n, await core.readMarketView(chain, st)) + S7 : 1_710n * S7;
    if (blend) await roomToBorrow(borrow);
    sent(`supply ${core.fmt7(supply)} XLM`, await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, supply)])], sign()));
    sent(`borrow ${core.fmt7(borrow)} ${debt}`, await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, borrow)])], sign()));
    // give the pool its USDC back whatever happens next: the account repays its debt with the reserve
    // the rescue left, or the whole reserve if none landed (Blend refunds any excess)
    if (blend)
      cleanUp = async () => {
        const left = BigInt(await read<bigint>(admin.publicKey(), PUSD, "balance", [sv.addr(acct)]));
        if (left > 0n) sent(`repay ${core.fmt7(left)} ${debt} from the account (clean-up)`, await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.REPAY, PUSD, left)])], sign()));
        const u = await core.reserveUtilization(chain, admin.publicKey(), pool, PUSD);
        log(`${debt} utilization after the clean-up: ${pct(u.util)}`);
      };
    const from = (await chain.server.getLatestLedger()).sequence;
    sent("guard.register", await core.invoke(chain, owner, st.contracts.guard!, "register", [sv.addr(acct), sv.i128(10_500_000n), sv.i128(11_500_000n), sv.i128(500n * S7)], sign()));
    log(`opened: ${core.fmt7(supply)} XLM supplied, ${core.fmt7(borrow)} ${debt} borrowed and kept as the reserve, registered (trigger 1.05, target 1.15, cap 500)`);

    if (alertsChat) {
      log(`subscribing Telegram chat ${alertsChat} to ${acct} on the alerts service (Run Command, about a minute)`);
      const out = azure("alerts-watch.sh", [alertsChat, acct]);
      if (!/"changed":\s*true|Already watching/.test(out)) throw new Error(`the alerts service did not subscribe the chat: ${out.slice(-600)}`);
      log("subscribed: the chat was told");
    }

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
        rescue = r;
        break;
      }
      const hf = await read<bigint>(admin.publicKey(), st.contracts.guard!, "health", [sv.addr(acct)]).catch(() => undefined);
      log(`not rescued yet (${Math.round((Date.now() - t0) / 1000)} s, HF ${hf === undefined ? "?" : core.fmt7(hf)})`);
    }
    if (!rescue) throw new Error(`no rescue of ${acct} within ${WAIT_S} s`);
  } finally {
    if (cleanUp) {
      try {
        await cleanUp();
      } catch (e) {
        log(`clean-up repay failed (the drill account keeps its loan): ${explain(e)}`);
      }
    }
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
  if (alertsChat && rescue) {
    const a = await alertFor(rescue.hash);
    log(`ALERT: Telegram took the rescue alert for chat ${a.chat} at ${a.telegramDate}, ${a.delayS} s after the rescue ledger closed (${a.ledgerClosedAt}); limit ${ALERT_LIMIT_S} s`);
    if (a.delayS > ALERT_LIMIT_S) throw new Error(`the rescue alert took ${a.delayS} s, over ${ALERT_LIMIT_S} s`);
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
