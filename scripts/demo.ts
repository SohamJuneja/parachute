// npm run demo         crash and recover, twin fill projected (target under 3 minutes)
// npm run demo:full    same flow, the liquidator really fills the twin's auction
//
// Every run opens two NEW accounts in the existing pool, so it never depends on
// earlier state: "protected" (rescue delegate, guard registration) and "twin"
// (same account contract, no delegate). Both supply 10,000 XLM, borrow 1,710
// PUSD at $0.30 and keep 400 PUSD. Then XLM goes to $0.245 (the keeper rescues
// the protected account), to $0.225 (the liquidator opens the twin's auction)
// and back to $0.30, and the script prints both accounts' equity.

import type { Keypair } from "@stellar/stellar-sdk";
import { type AuctionData, type FillQuote, mulCeil, mulFloor, quoteFill, firstProfitable, SCALAR_12, SCALAR_7, usd, type Market } from "../keeper/src/auction.ts";
import { Liquidator, minProfitFromEnv, type Filled, printFill, fmtTokens } from "../keeper/src/liquidation.ts";
import { equity, healthFactor, readMarket, readPositions } from "../keeper/src/market.ts";
import { Keeper, type RescueResult, type Watched } from "../keeper/src/rescuer.ts";
import { ensureFreshPrices, parse7 } from "./lib/demo.ts";
import { ensureLiquidatorFunded, ensurePoolLiquidity } from "./lib/funding.ts";
import {
  accountOwnerSigner,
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
} from "./lib/net.ts";

const FULL = process.argv.includes("--full");
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
const say = (msg: string) => console.log(`[${elapsed().padStart(7)}] ${msg}`);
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

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  const key = (n: string): Keypair => need(loadKey(n), `.keys/${n}.json`);
  const [admin, issuer, lender, userOwner, twinOwner, keeperKp, liqKp] = ["admin", "issuer", "lender", "user_owner", "twin_owner", "keeper", "liquidator"].map(key) as Keypair[];
  const A = admin!.publicKey();
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = need(st.contracts.pool, "pool");
  const oracle = need(st.contracts.demo_oracle, "demo_oracle");
  const guard = need(st.contracts.guard, "guard");
  const delegate = need(st.contracts.rescue_delegate, "rescue_delegate");
  const accountWasm = need(st.wasm.account, "account wasm");

  console.log(`Parachute demo (${FULL ? "full: the liquidator really fills" : "fast: the twin fill is projected"})`);
  say("preparing: price freshness, pool liquidity, liquidator funding");
  await ensureFreshPrices(st, admin!);
  await ensurePoolLiquidity(st, issuer!, lender!);
  await ensureLiquidatorFunded(st, issuer!, liqKp!);

  const setXlm = async (price: string) => {
    const r = await invoke(admin!, oracle, "set_price", [sv.addr(XLM), sv.i128(parse7(price))]);
    say(`XLM -> $${price}`);
    link("set_price", r.hash);
  };
  await setXlm("0.30");

  // ---------- two new accounts ----------
  const id = Date.now().toString(36);
  say(`opening demo accounts (run ${id})`);
  const open = async (role: "protected" | "twin", owner: Keypair, withDelegate: boolean): Promise<UserRecord> => {
    const dep = await deployContract(
      owner,
      accountWasm,
      saltFor(st.runId, `demo:${id}:${role}`),
      [sv.bytes(owner.rawPublicKey()), withDelegate ? sv.addr(delegate) : sv.void()],
      `deploy demo ${role}`,
    );
    const acct = dep.id;
    if (dep.hash) link(`${role}: deploy account ${acct}`, dep.hash);
    const f = await server.fundAddress(acct);
    link(`${role}: friendbot 10,000 XLM`, f.txHash);
    const sign = { custom: { [acct]: accountOwnerSigner(owner) } };
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    link(`${role}: supply 10,000 XLM`, (await invoke(owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL)])], sign)).hash);
    link(`${role}: borrow 1,710 PUSD`, (await invoke(owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, BORROW)])], sign)).hash);
    const spend = BORROW - KEEP;
    link(`${role}: spend 1,310 PUSD, keep 400`, (await invoke(owner, PUSD, "transfer", [sv.addr(acct), sv.addr(owner.publicKey()), sv.i128(spend)], sign)).hash);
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
    const sign = { custom: { [twin.account]: accountOwnerSigner(twinOwner!) } };
    const r = await invoke(twinOwner!, pool, "submit", [sv.addr(twin.account), sv.addr(twin.account), sv.addr(twin.account), sv.vec([request(REQ.DELETE_LIQUIDATION, PUSD, 0n)])], sign);
    link("twin owner cancels its auction (request 9)", r.hash);
  }

  const mEnd = await readMarket(st, A);
  const now = { protected: await equity(st, A, prot.account, p030, mEnd), twin: await equity(st, A, twin.account, p030, mEnd) };
  const rows: [string, bigint, bigint, bigint][] = [];
  rows.push(["protected (rescued)", start.protected.equity, now.protected.equity, now.protected.collateralXlm + now.protected.walletXlm]);
  if (filled) {
    rows.push([`twin (filled at k=${filled.k}, realised)`, start.twin.equity, now.twin.equity, now.twin.collateralXlm + now.twin.walletXlm]);
  } else {
    const tp = await readPositions(st, A, twin.account);
    for (const q of proj) {
      const e = projectEquity(BigInt(tp.collateral["0"] ?? 0n), BigInt(tp.liabilities["1"] ?? 0n), now.twin.pusdBalance, now.twin.walletXlm, auction, q, mEnd, XLM, PUSD, p030);
      rows.push([`twin (fill projected at k=${q.k})`, start.twin.equity, e.equity, e.xlm]);
    }
  }

  console.log("\nEquity at XLM $0.30 (collateral value + PUSD in the account - PUSD debt):");
  console.log(`  ${"account".padEnd(34)}${"start".padStart(12)}${"now".padStart(12)}${"change".padStart(12)}${"XLM held".padStart(16)}`);
  for (const [name, s, n, x] of rows) {
    console.log(`  ${name.padEnd(34)}${usd(s).padStart(12)}${usd(n).padStart(12)}${usd(n - s).padStart(12)}${fmt7(x).padStart(16)}`);
  }
  console.log(`\n  rescue fee paid by the protected account: ${fmt7(rescue.report.fee)} PUSD (${rescue.report.fee_bps} bps), repaid ${fmt7(rescue.report.repaid)} PUSD`);
  if (filled) {
    printFill(filled);
  }
  console.log(`\nelapsed ${elapsed()}`);
  if (!FULL) {
    console.log(
      "\nNOTE: in fast mode the twin's liquidation is PROJECTED from Blend's auction math on the live auction; no liquidator filled it, " +
        "and its owner cancelled the auction after the recovery. Run `npm run demo:full` to watch a real fill (about 15 more minutes).",
    );
  }
}

/** Twin equity at `price` if the auction is filled as `q` (positions minus lot and bid). */
function projectEquity(
  bXlm: bigint,
  dPusd: bigint,
  pusdBalance: bigint,
  walletXlm: bigint,
  _a: AuctionData,
  q: FillQuote,
  m: Market,
  XLM: string,
  PUSD: string,
  price: bigint,
): { equity: bigint; xlm: bigint } {
  const b = bXlm - (q.lot[XLM] ?? 0n);
  const d = dPusd - (q.bid[PUSD] ?? 0n);
  const xlm = mulFloor(b, m.bRate[XLM]!, SCALAR_12);
  const coll = mulFloor(xlm, price, SCALAR_7);
  const liab = mulCeil(mulCeil(d, m.dRate[PUSD]!, SCALAR_12), m.price[PUSD]!, SCALAR_7);
  return { equity: coll + pusdBalance - liab, xlm: xlm + walletXlm };
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

