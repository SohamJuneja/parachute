// npm run demo         crash and recover, twin fill projected (target under 3 minutes)
// npm run demo:full    same flow, the liquidator really fills the twin's auction
//
// Every run opens two NEW accounts in the existing pool, so it never depends on
// earlier state: "protected" (rescue delegate, guard registration) and "twin"
// (same account contract, no delegate). Both supply 10,000 XLM, borrow 1,710
// PUSD at $0.30 and keep 400 PUSD. Then XLM goes to $0.245 (the keeper rescues
// the protected account), to $0.225 (the liquidator opens the twin's auction)
// and back to $0.30, and the script prints both accounts' equity.
//
// In full mode the realised numbers (tx hashes, k at the fill, both equity
// changes) are written to docs/evidence.json, which the web banner reads.
//
// Keys: on a fresh clone there is no .keys/, so the run makes throwaway keys and
// friendbot funds them, as the web demo does. The maintainer's .keys/ (from
// setup:testnet) are used when all seven are present, which also tops up the
// pool and the liquidator with the issuer's PUSD.
//
// The oracle is shared with every other run (the web demo included), so the
// run takes its lock (LOCK_TTL_LEDGERS) once the preparation is done, renews
// it before each price step and releases it at the end, also on failure
// (packages/core/src/oracle-lock.ts). The oracle caps one hold at 120 ledgers;
// demo:full's auction wait is longer, so it lets the lock lapse at the cap,
// takes it again after the 12-ledger cooldown and sets $0.225 again.

import { writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { COOLDOWN_LEDGERS, LOCK_TTL_LEDGERS, MAX_HOLD_LEDGERS, OracleLock } from "../packages/core/src/index.ts";
import { type AuctionData, quoteFill, firstProfitable, usd } from "../keeper/src/auction.ts";
import { Liquidator, minProfitFromEnv, type Filled, printFill, fmtTokens } from "../keeper/src/liquidation.ts";
import { equity, equityAfterFill, healthFactor, readMarket, readPositions } from "../keeper/src/market.ts";
import { Keeper, type RescueResult, type Watched } from "../keeper/src/rescuer.ts";
import { ensureFreshPrices, parse7, setPrice } from "./lib/demo.ts";
import { ensureLiquidatorFunded, ensurePoolLiquidity, requirePoolCash, SELF_FUND_PUSD, selfFundLiquidator } from "./lib/funding.ts";
import {
  chain,
  deployContract,
  fmt7,
  invoke,
  loadKey,
  loadState,
  request,
  REQ,
  S7,
  saltFor,
  saveState,
  server,
  sv,
  txLink,
  type UserRecord,
  explain,
  log,
  setLogStamp,
} from "./lib/net.ts";

const FULL = process.argv.includes("--full");
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
// One stamp format for the whole run: seconds since the start, on the demo's own lines and on the chain's retries and waits (net.ts log).
setLogStamp(() => elapsed().padStart(7));
const say = log;
const link = (label: string, hash: string) => say(`  ${label}: ${txLink(hash)}`);

const COLLATERAL = 10_000n * S7;
const BORROW = 1_710n * S7;
const KEEP = 400n * S7;
const TRIGGER = 10_500_000n;
const TARGET = 11_500_000n;
const CAP = 500n * S7;

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`missing ${what}: run npm run setup:testnet first`);
  return v;
}

const ROLES = ["admin", "issuer", "lender", "user_owner", "twin_owner", "keeper", "liquidator"] as const;

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  // The maintainer's .keys/ (from setup:testnet) when all of them are there;
  // otherwise, as on a fresh clone, throwaway keys funded by friendbot, like the
  // web demo: set_price is open to the lock holder, the spent PUSD is burned by
  // sending it to its issuer, and no key can top the pool up, so the run checks
  // its PUSD cash first.
  const saved = ROLES.map((n) => loadKey(n));
  const keyed = saved.every((k) => k !== undefined);
  const [admin, issuer, lender, userOwner, twinOwner, keeperKp, liqKp] = keyed
    ? (saved as Keypair[])
    : [Keypair.random(), undefined, undefined, Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
  // Simulations only need an existing account as their source: the admin's public key from testnet.json.
  const A = need(st.accounts.admin, "accounts.admin in deployments/testnet.json");
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = need(st.contracts.pool, "pool");
  need(st.contracts.demo_oracle, "demo_oracle");
  const guard = need(st.contracts.guard, "guard");
  const delegate = need(st.contracts.rescue_delegate, "rescue_delegate");
  const accountWasm = need(st.wasm.account, "account wasm");

  console.log(`Parachute demo (${FULL ? "full: the liquidator really fills" : "fast: the twin fill is projected"})`);
  if (!keyed) {
    say("no .keys/ here: using five throwaway testnet keys (price setter, two loan owners, keeper, liquidator)");
    const named: [Keypair, string][] = [
      [admin!, "price setter"],
      [userOwner!, "protected owner"],
      [twinOwner!, "twin owner"],
      [keeperKp!, "keeper"],
      [liqKp!, "liquidator"],
    ];
    const funded = await Promise.all(named.map(([k]) => server.fundAddress(k.publicKey())));
    named.forEach(([k, label], i) => link(`friendbot funded the ${label} ${k.publicKey()}`, funded[i]!.txHash));
  }

  let lastWaitLog = 0;
  const lock = new OracleLock(chain, st, admin!, {
    onWait: (w) => {
      if (Date.now() - lastWaitLog < 30_000) return;
      lastWaitLog = Date.now();
      if (w.cooldown) say(`this run used the oracle's ${MAX_HOLD_LEDGERS}-ledger hold cap: the oracle is free for others until ledger ${w.expiresLedger}, about ${w.secondsLeft}s; polling every 5 s`);
      else say(`Another visitor is running the crash, about ${w.secondsLeft}s left (lock held by ${w.holder} until ledger ${w.expiresLedger}); polling every 5 s`);
    },
  });
  // Taken in run() once the preparation is done: the oracle caps one hold at
  // MAX_HOLD_LEDGERS, so the lock covers only the steps that need the price.
  let locked = false;
  const takeLock = async (): Promise<void> => {
    const got = await lock.acquire();
    locked = true;
    link(`took the oracle lock for ${LOCK_TTL_LEDGERS} ledgers${got.waitedMs > 0 ? ` after waiting ${Math.round(got.waitedMs / 1000)} s` : ""}`, got.sent.hash);
  };
  try {
    await run();
  } finally {
    if (locked) {
      try {
        link("released the oracle lock", (await lock.release()).hash);
      } catch (e) {
        say(`could not release the oracle lock (it expires by itself at ledger ${lock.expiresLedger}): ${explain(e)}`);
      }
    }
  }

  async function renew(): Promise<void> {
    const r = await lock.renew();
    link(r.reacquired ? `re-took the oracle lock after waiting ${Math.round(r.waitedMs / 1000)} s` : "renewed the oracle lock", r.sent.hash);
  }

  async function run(): Promise<void> {
    say(`preparing: price freshness, pool liquidity${FULL ? ", liquidator funding" : ""}`);
    await ensureFreshPrices(st, admin!);
    if (issuer && lender) {
      await ensurePoolLiquidity(st, issuer, lender);
      await ensureLiquidatorFunded(st, issuer, liqKp!);
    } else {
      const borrows = 2n * BORROW + (FULL ? SELF_FUND_PUSD : 0n);
      say(`  the pool holds ${fmt7(await requirePoolCash(st, borrows))} PUSD; this run borrows ${fmt7(borrows)}`);
      if (FULL) {
        say("  no issuer key to mint PUSD for the liquidator's fill: a throwaway funder borrows it from the pool");
        for (const [label, h] of await selfFundLiquidator(st, liqKp!, async (g) => (await server.fundAddress(g)).txHash)) link(label, h);
      }
    }

    await takeLock();
    const setXlm = async (price: string, renewFirst = true) => {
      if (renewFirst) await renew();
      const r = await setPrice(st, admin!, XLM, parse7(price));
      say(`XLM -> $${price}`);
      link("set_price", r.hash);
    };
    await setXlm("0.30", false);

    // ---------- two new accounts ----------
    const id = Date.now().toString(36);
    say(`opening demo accounts (run ${id})`);
    const open = async (role: "protected" | "twin", owner: Keypair, withDelegate: boolean): Promise<UserRecord> => {
      const dep = await deployContract(
        owner,
        accountWasm,
        saltFor(st.runId, `demo:${id}:${role}`),
        [sv.addr(owner.publicKey()), withDelegate ? sv.addr(delegate) : sv.void()],
        `deploy demo ${role}`,
      );
      const acct = dep.id;
      if (dep.hash) link(`${role}: deploy account ${acct}`, dep.hash);
      const f = await server.fundAddress(acct);
      link(`${role}: friendbot 10,000 XLM`, f.txHash);
      const sign = { owners: { [acct]: owner.publicKey() } };
      const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
      link(`${role}: supply 10,000 XLM`, (await invoke(owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign)).hash);
      link(`${role}: borrow 1,710 PUSD`, (await invoke(owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign)).hash);
      const spend = BORROW - KEEP;
      // Sent to the PUSD issuer, which burns it, so the owner needs no trustline (as in the web demo).
      const burn = sv.addr(need(st.assets.pusd!.issuer, "PUSD issuer"));
      link(`${role}: spend 1,310 PUSD (sent to the issuer, which burns it), keep 400`, (await invoke(owner, PUSD, "transfer", [sv.addr(acct), burn, sv.i128(spend)], sign)).hash);
      let guardCfg: Record<string, string> | null = null;
      if (withDelegate) {
        const r = await invoke(owner, guard, "register", [sv.addr(acct), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign);
        link(`${role}: guard.register trigger 1.05 target 1.15 cap 500`, r.hash);
        guardCfg = { trigger: TRIGGER.toString(), target: TARGET.toString(), cap: CAP.toString() };
      }
      return { account: acct, owner: owner.publicKey(), delegate: withDelegate ? delegate : null, guard: guardCfg };
    };
    const [prot, twin] = await Promise.all([open("protected", userOwner!, true), open("twin", twinOwner!, false)]);
    st.demo = { id, mode: FULL ? "full" : "fast", startedAt: new Date(t0).toISOString(), users: { protected: prot, twin } };
    saveState(st);
    const W = { protected: { name: "demo protected", account: prot.account, delegate } as Watched, twin: { name: "demo twin", account: twin.account, delegate: null } as Watched };

    const p030 = parse7("0.30");
    const m0 = await readMarket(st, A);
    const start = { protected: await equity(st, A, prot.account, p030, m0), twin: await equity(st, A, twin.account, p030, m0) };
    const hfs = async (label: string) => {
      const m = await readMarket(st, A);
      const [hp, ht] = await Promise.all([healthFactor(st, A, prot.account, m), healthFactor(st, A, twin.account, m)]);
      say(`${label}: HF protected ${fmt7(hp)}, twin ${fmt7(ht)}`);
    };
    await hfs("at $0.30");

    // ---------- crash 1: rescue ----------
    await setXlm("0.245");
    await hfs("at $0.245");
    say("keeper pass");
    const keeper = new Keeper(st, keeperKp!);
    await keeper.ensureTrustline();
    const rescues: RescueResult[] = await keeper.pass([W.protected]);
    const rescue = rescues[0];
    if (!rescue) throw new Error("the keeper did not rescue the protected account");

    // ---------- crash 2: liquidation auction ----------
    await setXlm("0.225");
    await hfs("at $0.225");
    say("liquidator pass");
    const liq = new Liquidator(st, liqKp!, minProfitFromEnv());
    const created = (await liq.pass([W.twin])).created[0];
    if (!created) throw new Error("the liquidator did not create the twin's auction");
    link("new_auction", created.hash);
    const auction: AuctionData = need(await liq.getAuction(twin.account), "twin auction on chain");
    const mCrash = await readMarket(st, A);
    const kFirst = need(firstProfitable(auction, mCrash), "a profitable offset");
    const proj = [quoteFill(auction, kFirst, mCrash), quoteFill(auction, 200, mCrash)];
    say(`twin auction read from chain: block ${auction.block}, percent ${created.percent} (valid ${created.window[0]}..${created.window[1]})`);
    say(`  lot ${fmtTokens(auction.lot, st)}, bid ${fmtTokens(auction.bid, st)}`);
    for (const q of proj) {
      say(
        `  projected fill at k=${q.k} (~${q.k * 5} s after the auction starts at 5 s per ledger): lot ${fmt7(q.lot[XLM] ?? 0n)} XLM (${usd(q.lotUsd)}), ` +
          `bid ${fmt7(q.bid[PUSD] ?? 0n)} PUSD (${usd(q.bidUsd)}), twin loss at $0.225 ${usd(q.profit)}`,
      );
    }

    let filled: Filled | undefined;
    if (FULL) {
      say(`waiting for the fill (MIN_PROFIT_USD ${usd(liq.minProfit)}): about ${(kFirst * 5) / 60 | 0} minutes`);
      let last = 0;
      let lastLog = 0;
      while (!filled) {
        const seq = (await server.getLatestLedger()).sequence;
        if (seq > last) {
          last = seq;
          const k = seq + 1 - auction.block;
          // Keep the price at $0.225 for the whole wait: renew well before the lock lapses.
          // At the oracle's hold cap (MAX_HOLD_LEDGERS) renewing no longer helps: let
          // the lock lapse, wait out the cooldown (acquire), then set $0.225 again.
          if (lock.atCap) {
            if (lock.expiresLedger !== null && seq >= lock.expiresLedger) {
              say(`  the oracle lock reached its ${MAX_HOLD_LEDGERS}-ledger hold cap; the oracle is free for others for ${COOLDOWN_LEDGERS} ledgers, then this run takes it again`);
              await takeLock();
              await setXlm("0.225", false);
            }
          } else if (lock.expiresLedger !== null && lock.expiresLedger - seq < 15) await renew();
          // Quote quietly far from profit; run real passes near it.
          if (k < kFirst - 3) {
            if (Date.now() - lastLog > 60_000) {
              say(`  k=${k}, ${kFirst - k} ledgers to the first profitable offset`);
              lastLog = Date.now();
            }
          } else {
            filled = (await liq.pass([W.twin])).filled[0];
          }
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      link("fill", filled.hash);
    }

    // ---------- recovery ----------
    await setXlm("0.30");
    await hfs("at $0.30");
    if (!FULL) {
      // The twin is healthy again; its owner cancels the open auction (request 9:
      // pool/src/pool/actions.rs:267-275, health is checked at the end of submit).
      const sign = { owners: { [twin.account]: twinOwner!.publicKey() } };
      const r = await invoke(twinOwner!, pool, "submit", [sv.addr(twin.account), sv.addr(twin.account), sv.addr(twin.account), sv.vec([request(REQ.DELETE_LIQUIDATION, PUSD, 0n)])], sign);
      link("twin owner cancels its auction (request 9)", r.hash);
    }

    const mEnd = await readMarket(st, A);
    const now = { protected: await equity(st, A, prot.account, p030, mEnd), twin: await equity(st, A, twin.account, p030, mEnd) };
    const rows: [string, bigint, bigint, bigint][] = [];
    /** For the line under the table: the twin's loss at the low, XLM it gave up, debt cleared (USD), equity change at $0.30. */
    let twinWhy: { lossLow: bigint; xlmLost: bigint; debtCleared: bigint; change: bigint } | undefined;
    const twinXlmStart = start.twin.collateralXlm + start.twin.walletXlm;
    rows.push(["protected (rescued)", start.protected.equity, now.protected.equity, now.protected.collateralXlm + now.protected.walletXlm]);
    if (filled) {
      rows.push([`twin (filled at k=${filled.k}, realised)`, start.twin.equity, now.twin.equity, now.twin.collateralXlm + now.twin.walletXlm]);
      twinWhy = { lossLow: filled.realised, xlmLost: twinXlmStart - (now.twin.collateralXlm + now.twin.walletXlm), debtCleared: filled.bidPaid, change: now.twin.equity - start.twin.equity };
    } else {
      const tp = await readPositions(st, A, twin.account);
      for (const q of proj) {
        const e = equityAfterFill(BigInt(tp.collateral["0"] ?? 0n), BigInt(tp.liabilities["1"] ?? 0n), now.twin.pusdBalance, now.twin.walletXlm, q, mEnd, XLM, PUSD, p030);
        rows.push([`twin (fill projected at k=${q.k})`, start.twin.equity, e.equity, e.xlm]);
        twinWhy ??= { lossLow: q.profit, xlmLost: twinXlmStart - e.xlm, debtCleared: q.bidUsd, change: e.equity - start.twin.equity };
      }
    }

    console.log("\nEquity at XLM $0.30 (collateral value + PUSD in the account - PUSD debt):");
    console.log(`  ${"account".padEnd(34)}${"start".padStart(12)}${"now".padStart(12)}${"change".padStart(12)}${"XLM held".padStart(16)}`);
    for (const [name, s, n, x] of rows) {
      console.log(`  ${name.padEnd(34)}${usd(s).padStart(12)}${usd(n).padStart(12)}${usd(n - s).padStart(12)}${fmt7(x).padStart(16)}`);
    }
    if (twinWhy) {
      const w = twinWhy;
      console.log(
        `\n  why the twin ends down more than ${usd(w.lossLow)}: that is only the liquidator's discount at $0.225. The fill takes ${fmt7(w.xlmLost)} XLM from it for ${usd(w.debtCleared)} of debt at the low; back at $0.30 that XLM is worth ${usd((w.xlmLost * p030) / S7)}, so the twin's equity ends ${usd(-w.change)} lower.`,
      );
    }
    console.log(`\n  rescue fee paid by the protected account: ${fmt7(rescue.report.fee)} PUSD (${rescue.report.fee_bps} bps), repaid ${fmt7(rescue.report.repaid)} PUSD`);
    if (filled) {
      printFill(filled);
      const card = async (account: string, e: typeof now.protected) => ({
        hf: fmt7(await healthFactor(st, A, account, mEnd)),
        xlmHeld: fmt7(e.collateralXlm + e.walletXlm),
        debtPusd: fmt7(e.liabilityPusd),
        reservePusd: fmt7(e.pusdBalance),
        equityUsd: fmt7(e.equity),
      });
      writeEvidence(st, {
        cards: { protected: await card(prot.account, now.protected), twin: await card(twin.account, now.twin) },
        startEquityUsd: { protected: fmt7(start.protected.equity), twin: fmt7(start.twin.equity) },
        protectedAccount: prot.account,
        twinAccount: twin.account,
        rescue: rescue.hash,
        rescueFee: rescue.report.fee,
        auction: created.hash,
        fill: filled,
        protectedChange: now.protected.equity - start.protected.equity,
        twinChange: now.twin.equity - start.twin.equity,
      });
    }
    console.log(`\nelapsed ${elapsed()} (before releasing the lock)`);
    if (!FULL) {
      console.log(
        "\nNOTE: in fast mode the twin's liquidation is PROJECTED from Blend's auction math on the live auction; no liquidator filled it, " +
          "and its owner cancelled the auction after the recovery. Run `npm run demo:full` to watch a real fill (about 15 more minutes).",
      );
    }
  }
}

// docs/evidence.json: the realised numbers of the last full run, read by the web
// banner and idle cards. Amounts are at XLM $0.30, formatted and with 7 decimals.
function writeEvidence(
  st: NonNullable<ReturnType<typeof loadState>>,
  e: {
    cards: Record<"protected" | "twin", { hf: string; xlmHeld: string; debtPusd: string; reservePusd: string; equityUsd: string }>;
    startEquityUsd: Record<"protected" | "twin", string>;
    protectedAccount: string;
    twinAccount: string; rescue: string; rescueFee: bigint; auction: string; fill: Filled; protectedChange: bigint; twinChange: bigint },
): void {
  const tx = (hash: string) => ({ hash, url: txLink(hash) });
  const amount = (v: bigint) => ({ usd: usd(v), value: fmt7(v) });
  const out = {
    date: new Date().toISOString(),
    network: "testnet",
    runId: st.runId,
    contracts: {
      pool: st.contracts.pool,
      guard: st.contracts.guard,
      rescue_delegate: st.contracts.rescue_delegate,
      demo_oracle: st.contracts.demo_oracle,
      backstop: st.contracts.backstop,
    },
    accounts: { protected: e.protectedAccount, twin: e.twinAccount },
    txs: { rescue: tx(e.rescue), auction: tx(e.auction), fill: tx(e.fill.hash) },
    k: e.fill.k,
    fillLedger: e.fill.ledger,
    protectedChange: amount(e.protectedChange),
    twinChange: amount(e.twinChange),
    rescueFeePusd: fmt7(e.rescueFee),
    // End state at XLM $0.30, after the recovery: what the web page shows as the recorded run.
    xlmPriceEnd: "0.3000000",
    startEquityUsd: e.startEquityUsd,
    cards: e.cards,
  };
  writeFileSync(new URL("../docs/evidence.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
  say("wrote docs/evidence.json");
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});

