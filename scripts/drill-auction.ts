// npm run drill:auction
//
// Auction-window drill on testnet, sent for real (not simulated):
// Keys: the maintainer's .keys/ (admin, user_owner, keeper, liquidator) when all
// are there, otherwise throwaway keys friendbot funds (savedOrThrowawayKeys).
//   1. deploy and fund a new Parachute account (owner: user_owner), supply
//      10,000 XLM, borrow 1,710 PUSD, keep 400, register with the guard;
//   2. under the shared oracle lock, move XLM to $0.225 (HF about 0.94, below
//      1.0) and let the liquidator open a user-liquidation auction on it;
//   3. wait until the auction is about 50 ledgers old (k = ledger - block);
//   4. the keeper rescues it: guard.rescue submits [Repay, DeleteLiquidationAuction]
//      (contracts/guard/src/lib.rs rescue; Blend request 9, pool/src/pool/actions.rs:267-276);
//   5. checks: the auction is gone (pool get_auction fails) and the guard's
//      rescue event for the account says auction_cancelled = true (read with
//      rescueHistory, the same reader /protect uses).
// Then XLM goes back to $0.30 and the lock is released, also on failure.
// Prints every transaction link.

import * as core from "../packages/core/src/index.ts";
import { chain, explain, loadState, log, REQ, request, S7, saltFor, savedOrThrowawayKeys, sv, txLink } from "./lib/net.ts";

const COLLATERAL = 10_000n * S7;
const BORROW = 1_710n * S7;
const KEEP = 400n * S7;
const TRIGGER = 10_500_000n;
const TARGET = 11_500_000n;
const CAP = 500n * S7;
const K_TARGET = Number(process.env.DRILL_K ?? 50);

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`missing ${what}`);
  return v;
}

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  const { keys } = await savedOrThrowawayKeys(["admin", "user_owner", "keeper", "liquidator"] as const, (a) => chain.server.fundAddress(a), log);
  const { admin, user_owner: owner, keeper: keeperKp, liquidator: liqKp } = keys;
  const pool = need(st.contracts.pool, "pool");
  const guard = need(st.contracts.guard, "guard");
  const delegate = need(st.contracts.rescue_delegate, "rescue_delegate");
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const links: [string, string][] = [];
  const sent = (label: string, s: { hash: string }) => {
    links.push([label, s.hash]);
    log(`  ${label}: ${txLink(s.hash)}`);
  };

  const lock = new core.OracleLock(chain, st, admin, {
    ttl: 60, // demo_oracle MAX_LOCK_TTL; renewed every 20 ledgers while waiting
    onWait: (w) => log(`oracle lock held by ${w.holder} until ledger ${w.expiresLedger}, about ${w.secondsLeft}s; waiting`),
  });
  let account: string | undefined;
  let auctionOpen = false;
  const sign = () => ({ owners: { [account!]: owner.publicKey() } });
  const setXlm = async (price: string) => {
    await lock.renew();
    sent(`XLM -> $${price}`, await core.setPrice(chain, st, admin, XLM, core.parse7(price)));
  };

  const got = await lock.acquire();
  sent("oracle lock", got.sent);
  try {
    for (const r of await core.ensureFreshPrices(chain, st, admin)) sent("re-stamp stale price", r);
    await setXlm("0.30");

    const dep = await core.deployContract(chain, owner, st.wasm.account!, saltFor(st.runId, `drill:${Date.now().toString(36)}`), [sv.addr(owner.publicKey()), sv.addr(delegate)], "deploy drill account");
    account = dep.id;
    if (dep.hash) sent("deploy account", { hash: dep.hash });
    log(`account ${account}`);
    await chain.server.fundAddress(account);
    const self3 = [sv.addr(account), sv.addr(account), sv.addr(account)];
    sent("supply 10,000 XLM", await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign()));
    sent("borrow 1,710 PUSD", await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign()));
    // Spent by sending it to its issuer, which burns it: a throwaway owner has no PUSD trustline.
    sent("spend 1,310 PUSD", await core.invoke(chain, owner, PUSD, "transfer", [sv.addr(account), sv.addr(need(st.assets.pusd!.issuer, "PUSD issuer")), sv.i128(BORROW - KEEP)], sign()));
    sent("guard.register", await core.invoke(chain, owner, guard, "register", [sv.addr(account), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign()));

    const keeper = new core.Keeper(chain, st, keeperKp);
    const trust = await keeper.ensureTrustline();
    if (trust) sent("keeper PUSD trustline", trust);

    await setXlm("0.225");
    const hf0 = await core.read<bigint>(chain, admin.publicKey(), guard, "health", [sv.addr(account)]);
    log(`HF at $0.225: ${core.fmt7(hf0)}`);
    if (hf0 >= S7) throw new Error("HF is not below 1.0");

    const liq = new core.Liquidator(chain, st, liqKp, 0n);
    const created = await liq.createAuction({ name: "drill", account, delegate: null });
    auctionOpen = true;
    sent(`new_auction (percent ${created.percent})`, created);
    const block = created.auction.block;
    log(`auction block ${block}; waiting for k = ${K_TARGET} (about ${K_TARGET * 5} s)`);

    // The rescue takes about two ledgers to build and land: start at k - 2.
    let last = 0;
    for (;;) {
      const seq = (await chain.server.getLatestLedger()).sequence;
      if (seq >= block + K_TARGET - 2) break;
      if (seq - last >= 20) {
        await lock.renew();
        last = seq;
        log(`  ledger ${seq}, k = ${seq - block}`);
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
    await lock.renew();
    if (!(await liq.getAuction(account))) throw new Error("the auction is gone before the rescue");

    const startLedger = (await chain.server.getLatestLedger()).sequence;
    const res = await keeper.rescue("drill", account, delegate);
    sent("guard.rescue during the auction", res);
    const t = await chain.server.getTransaction(res.hash);
    const k = t.status === "SUCCESS" ? t.ledger - block : NaN;
    log(`rescue landed at ledger ${t.status === "SUCCESS" ? t.ledger : "?"}, k = ${k}`);
    log(`report: HF ${core.fmt7(res.report.hf_before)} -> ${core.fmt7(res.report.hf_after)}, repaid ${core.fmt7(res.report.repaid)} PUSD, fee ${core.fmt7(res.report.fee)} PUSD (${res.report.fee_bps} bps)`);

    const still = await liq.getAuction(account);
    auctionOpen = still !== undefined;
    log(`auction after the rescue: ${still ? "STILL OPEN" : "gone (get_auction fails)"}`);
    const hist = await core.rescueHistory(chain, st, account, startLedger);
    const ev = hist.lines.find((l) => l.hash === res.hash);
    log(`guard rescue event: ${ev ? JSON.stringify(ev, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : "NOT FOUND"}`);

    const ok = !still && ev?.auctionCancelled === true && Math.abs(k - K_TARGET) <= 5;
    console.log(`\nauction-window drill ${ok ? "OK" : "FAILED"}: k = ${k}, auction cancelled ${!still}, event auction_cancelled = ${ev?.auctionCancelled}`);
    if (!ok) process.exitCode = 1;
  } finally {
    try {
      await setXlm("0.30");
      if (account && auctionOpen) {
        sent("owner cancels the auction (cleanup)", await core.invoke(chain, owner, pool, "submit", [sv.addr(account), sv.addr(account), sv.addr(account), sv.vec([request(REQ.DELETE_LIQUIDATION, PUSD, 0n)])], sign()));
      }
    } catch (e) {
      log(`cleanup failed: ${explain(e)}`);
    }
    try {
      sent("release oracle lock", await lock.release());
    } catch (e) {
      log(`could not release the oracle lock (it expires by itself): ${explain(e)}`);
    }
    console.log("\ntransactions:");
    for (const [l, h] of links) console.log(`  ${l}: ${txLink(h)}`);
  }
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
