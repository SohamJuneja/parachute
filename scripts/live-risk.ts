// npm run live-risk [-- --pool C...] [--out research/live-risk.json]
//
// A read-only market signal from mainnet: how many open loans on a Blend pool
// sit close to liquidation right now. Free public RPC only (MAINNET_RPC_URL,
// default gateway.fm's); nothing is signed or sent, every read is a simulation.
//
// 1. Borrowers: every address the pool's events name over the RPC's event
//    window: supply, withdraw, supply_collateral, withdraw_collateral, borrow
//    repay and flash_loan (topic 2 is the user, Blend v2.0.0 pool/src/events.rs:185-303),
//    and the user of new_auction, fill_auction, delete_auction and bad_debt
//    (events.rs:157-160, 329-374), plus a fill's filler (its data[0]).
//    Stellar RPC keeps only about 7 days of events (getHealth
//    ledgerRetentionWindow), so a loan opened earlier and untouched since is
//    missed: every count here is a lower bound.
// 2. Each address's positions (pool.get_positions), the pool's reserves
//    (get_reserve_list, get_reserve: accrued to the current ledger,
//    pool/src/contract.rs:443-446) and the pool oracle's prices (get_config
//    .oracle, decimals, lastprice(Asset::Stellar)), the reads Blend's own
//    health check makes (pool/src/pool/pool.rs:102-131).
// 3. Each HF with packages/core blend-health.ts (Blend's health_factor.rs
//    step for step). Debt in USD is liability_raw: what the user owes, at
//    the oracle's price, before l_factor (the oracle's base is printed).
//
// 4. Each borrower's type: a G account or a C contract, and for a contract its
//    wasm hash (instance entry) and, if it answers, name() and symbol().
//
// 5. The oracle check (packages/core oracle-check.ts): the pool's XLM and USDC
//    prices against the median of Reflector, RedStone and Chainlink. A reserve
//    that is neither is listed as not checked.
//
// Prints the totals and writes them, with every borrower and every loan under
// 1.10, to --out. With --oracle it runs step 5 alone, in a few seconds, and
// writes nothing.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";

const ROOT = join(import.meta.dirname, "..");
const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i < 0 ? undefined : process.argv[i + 1];
};
const POOL = arg("--pool") ?? "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO"; // Blend "Fixed v2.1"
const OUT = arg("--out") ?? join(ROOT, "research", "live-risk.json");
const RPC_URL = process.env.MAINNET_RPC_URL ?? "https://soroban-rpc.mainnet.stellar.gateway.fm";
const PASSPHRASE = "Public Global Stellar Network ; September 2015";
const PAGE = 10_000;
const WINDOW = 5_000;
const PARALLEL = 4;
const BANDS = [1_1000000n, 1_0500000n, 1_0000000n]; // HF thresholds, 7 decimals (rescaled to the oracle's)

const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const c = core.makeChain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE, explorer: "https://stellar.expert/explorer/public", log, warn: (m) => log(`retrying: ${m}`) });

/** The user each pool event names, as in step 1 above. */
const USER_TOPIC: Record<string, number> = {
  supply: 2, withdraw: 2, supply_collateral: 2, withdraw_collateral: 2, borrow: 2, repay: 2, flash_loan: 2,
  new_auction: 2, fill_auction: 2, delete_auction: 2, bad_debt: 1,
};

type Reserve = { asset: string; config: { index: number; decimals: number; c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint; d_supply: bigint } };
type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };

/** The ledger a getEvents cursor points at: its TOID's high 32 bits (stellar-rpc cursor format "<toid>-<index>"). */
const cursorLedger = (cursor: string): number => Number(BigInt(cursor.split("-")[0]!) >> 32n);

/**
 * Every pool event from ledger `from` to `to`. A public RPC scans only so many
 * ledgers per getEvents call (gateway.fm stopped about 10,000 ledgers in), so
 * a short page does not mean the end: the scan goes in WINDOW-ledger ranges
 * and, inside each, follows the cursor until it reaches the range's end.
 * Events are de-duplicated by id.
 */
async function scanEvents(from: number, to: number): Promise<{ users: Set<string>; counts: Record<string, number>; liquidations: { ledger: number; time: string; user: string; tx: string }[]; first: number; last: number; firstAt: string; lastAt: string }> {
  const users = new Set<string>();
  const counts: Record<string, number> = {};
  const liquidations: { ledger: number; time: string; user: string; tx: string }[] = [];
  const seen = new Set<string>();
  let first = 0, last = 0, firstAt = "", lastAt = "";
  const filters = [{ type: "contract" as const, contractIds: [POOL] }];
  for (let start = from; start <= to; start += WINDOW) {
    const end = Math.min(start + WINDOW, to + 1); // endLedger is exclusive
    let page = await c.server.getEvents({ startLedger: start, endLedger: end, filters, limit: PAGE });
    for (;;) {
      for (const e of page.events) {
        // a cursor continuation has no end ledger, so ranges can overlap: count each event once
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        const topics = e.topic.map((t) => scValToNative(t));
        const kind = String(topics[0]);
        // auctions by type: 0 user liquidation, 1 bad debt, 2 interest (pool/src/auctions/auction.rs:18-23)
        const key = kind.endsWith("_auction") ? `${kind}:${topics[1]}` : kind;
        counts[key] = (counts[key] ?? 0) + 1;
        if (!first) [first, firstAt] = [e.ledger, e.ledgerClosedAt];
        [last, lastAt] = [e.ledger, e.ledgerClosedAt];
        const at = USER_TOPIC[kind];
        if (at !== undefined && typeof topics[at] === "string") users.add(topics[at] as string);
        if (key === "fill_auction:0") liquidations.push({ ledger: e.ledger, time: e.ledgerClosedAt, user: String(topics[2]), tx: e.txHash });
        if (kind === "fill_auction") {
          const filler = (scValToNative(e.value) as unknown[] | undefined)?.[0];
          if (typeof filler === "string") users.add(filler);
        }
      }
      const at = cursorLedger(page.cursor);
      if (page.events.length < PAGE && at >= end - 1) break;
      const next = await c.server.getEvents({ cursor: page.cursor, filters, limit: PAGE });
      if (next.cursor === page.cursor) throw new Error(`getEvents made no progress at ledger ${at} (cursor ${page.cursor})`);
      page = next;
    }
    log(`  ledgers ${start}..${end - 1}: ${Object.values(counts).reduce((a, b) => a + b, 0)} events so far`);
  }
  return { users, counts, liquidations, first, last, firstAt, lastAt };
}

async function inBatches<T, R>(xs: T[], f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await f(xs[i]!);
    }
  }));
  return out;
}

const usd = (v: bigint, scalar: bigint): number => Number(v) / Number(scalar);
const fmtUsd = (n: number): string => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const fmtHf = (hf: bigint, scalar: bigint): string => (Number(hf) / Number(scalar)).toFixed(4);

/** The pool's XLM and USDC prices against the providers' median, printed; the result goes in the output file. */
async function oracleCheck(list: string[]) {
  const known: Record<string, core.CheckSymbol> = { [core.nativeSac(c)]: "XLM", [core.mainnetUsdc()]: "USDC" };
  const assets = list.flatMap((sac) => (known[sac] ? [{ symbol: known[sac], code: known[sac], sac }] : []));
  const notChecked = await Promise.all(list.filter((sac) => !known[sac]).map(async (sac) => ({ asset: sac, symbol: await core.view<string>(c, sac, "symbol").then(String, () => null) })));
  const r = await core.oracleCheck(c, { name: "mainnet pool", pool: POOL, assets });
  console.log(`\nOracle check (a warning only): the pool's oracle ${r.oracle} against Stellar's oracle providers, ages at ${new Date(r.at * 1000).toISOString()}`);
  for (const a of r.assets) {
    const off = a.deviationPct === null ? "" : ` (${a.deviationPct >= 0 ? "+" : ""}${a.deviationPct.toFixed(2)}%)`;
    console.log(`  ${core.assetLine(a)}${off}`);
    if (a.poolPrice !== null) console.log(`    pool       ${core.fmtUsd(a.poolPrice)}  ${core.fmtAge(a.poolAgeS!)} old`);
    for (const p of a.providers) console.log(`    ${p.provider.padEnd(10)} ${p.price === null ? p.note : `${core.fmtUsd(p.price)}  ${core.fmtAge(p.ageS!)} old${p.fresh ? "" : `, ${p.note}, not counted`}`}`);
  }
  for (const n of notChecked) console.log(`  ${n.symbol ?? n.asset}: not checked (only XLM and USDC are)`);
  const w = r.worst;
  if (r.verdict === "disagree" && w) console.log(`  WARNING: this pool's oracle disagrees with the market by ${core.fmtDeviation(w.deviationPct!)} on ${w.code}.`);
  else console.log(r.verdict === "agree" ? "  They agree: every compared price is within 5% of the median." : "  No verdict: not every price could be compared.");
  return { ...r, not_checked: notChecked };
}

async function main() {
  const net = await c.server.getNetwork();
  if (net.passphrase !== PASSPHRASE) throw new Error(`RPC is on "${net.passphrase}", not mainnet`);
  if (process.argv.includes("--oracle")) {
    await oracleCheck(await core.view<string[]>(c, POOL, "get_reserve_list"));
    return;
  }
  const health = await c.server.getHealth();
  log(`RPC ${RPC_URL}: ledgers ${health.oldestLedger}..${health.latestLedger} (retention window ${health.ledgerRetentionWindow} ledgers)`);

  // A few ledgers past the oldest, so pruning between the two calls does not reject the request.
  const ev = await scanEvents(health.oldestLedger + 20, health.latestLedger);
  const total = Object.values(ev.counts).reduce((a, b) => a + b, 0);
  log(`${total} pool events from ledger ${ev.first} (${ev.firstAt}) to ${ev.last} (${ev.lastAt}); ${ev.users.size} addresses`);

  const users = [...ev.users].sort();
  const readFrom = (await c.server.getLatestLedger()).sequence;
  const positions = await inBatches(users, (u) => core.view<Positions>(c, POOL, "get_positions", [core.sv.addr(u)]));

  // The market after the positions, so every rate is accrued to at least the ledger of the last position read.
  const cfg = await core.view<{ oracle: string }>(c, POOL, "get_config");
  const list = await core.view<string[]>(c, POOL, "get_reserve_list");
  const reserves = await Promise.all(list.map((a) => core.view<Reserve>(c, POOL, "get_reserve", [core.sv.addr(a)])));
  const decimals = Number(await core.view<number>(c, cfg.oracle, "decimals"));
  const base = await core.view<unknown>(c, cfg.oracle, "base");
  const quotes = await Promise.all(list.map((a) => core.view<{ price: bigint; timestamp: bigint } | undefined>(c, cfg.oracle, "lastprice", [core.sv.vec([xdr.ScVal.scvSymbol("Stellar"), core.sv.addr(a)])])));
  const snap = await c.server.getLatestLedger();
  const snapAt = new Date(Number((await c.server.getLedgers({ startLedger: snap.sequence, pagination: { limit: 1 } })).ledgers[0]?.ledgerCloseTime ?? 0) * 1000).toISOString();

  const prices = new Map<number, bigint>();
  const br: core.BlendReserve[] = reserves.map((r, i) => {
    const q = quotes[i];
    if (q) prices.set(r.config.index, BigInt(q.price));
    return { index: r.config.index, decimals: r.config.decimals, cFactor: BigInt(r.config.c_factor), lFactor: BigInt(r.config.l_factor), bRate: BigInt(r.data.b_rate), dRate: BigInt(r.data.d_rate) };
  });
  const scalar = 10n ** BigInt(decimals);
  const bands = BANDS.map((b) => (b * scalar) / 10_000_000n);

  type Loan = { user: string; hf: bigint; debt: bigint; collateral: bigint };
  const loans: Loan[] = [];
  positions.forEach((p, i) => {
    const d = core.positionData(p, br, prices, decimals);
    const hf = core.hfOf(d);
    if (hf === undefined || d.liabilityRaw === 0n) return;
    loans.push({ user: users[i]!, hf, debt: d.liabilityRaw, collateral: d.collateralRaw });
  });
  loans.sort((a, b) => (a.hf < b.hf ? -1 : a.hf > b.hf ? 1 : 0));
  const debt = loans.reduce((a, l) => a + l.debt, 0n);
  const under = bands.map((b) => {
    const ls = loans.filter((l) => l.hf < b);
    return { count: ls.length, debt: ls.reduce((a, l) => a + l.debt, 0n) };
  });

  // The whole pool's debt, from each reserve's dToken supply (ceil, as a liability): how much of it the event window found.
  const poolDebt = reserves.reduce((a, r, i) => {
    const q = quotes[i];
    if (!q || BigInt(r.data.d_supply) === 0n) return a;
    const assetAmt = core.mulCeil(BigInt(r.data.d_supply), BigInt(r.data.d_rate), core.SCALAR_12);
    return a + core.mulCeil(BigInt(q.price), assetAmt, 10n ** BigInt(r.config.decimals));
  }, 0n);
  // Who borrows: a G account or a C contract; for a contract, its wasm hash and, if it answers, name() and symbol() (a vault share token does).
  const contracts = loans.filter((l) => l.user.startsWith("C")).map((l) => l.user);
  const wasm = contracts.length ? await core.instanceWasm(c, contracts) : new Map<string, string | null>();
  const label = async (id: string, fn: string): Promise<string | undefined> => core.view<string>(c, id, fn).then(String, () => undefined);
  const borrowers = await Promise.all(loans.map(async (l) => {
    const row = { user: l.user, type: l.user.startsWith("C") ? "contract" : "account", hf: fmtHf(l.hf, scalar), debt_usd: Math.round(usd(l.debt, scalar)) };
    if (row.type === "account") return row;
    return { ...row, wasm: wasm.get(l.user) ?? null, name: await label(l.user, "name"), symbol: await label(l.user, "symbol") };
  }));
  const contractDebt = loans.filter((l) => l.user.startsWith("C")).reduce((a, l) => a + l.debt, 0n);
  const lowest = loans.slice(0, 5).map((l) => ({ hf: fmtHf(l.hf, scalar), debt_usd: Math.round(usd(l.debt, scalar)) }));

  const assets = reserves.map((r, i) => ({
    index: r.config.index, asset: r.asset ?? list[i], decimals: r.config.decimals,
    c_factor: r.config.c_factor, l_factor: r.config.l_factor,
    price: quotes[i] ? fmtHf(BigInt(quotes[i]!.price), scalar) : null,
    price_time: quotes[i] ? new Date(Number(quotes[i]!.timestamp) * 1000).toISOString() : null,
  }));

  console.log(`\nBlend pool ${POOL} on mainnet, read at ledger ${snap.sequence} (${snapAt}); positions read from ledger ${readFrom}`);
  console.log(`oracle ${cfg.oracle}, base ${core.safeJson(base)}, ${decimals} decimals`);
  for (const a of assets) console.log(`  reserve ${a.index} ${a.asset}: price ${a.price} at ${a.price_time}, c_factor ${a.c_factor}, l_factor ${a.l_factor}`);
  console.log(`user-liquidation fills in the window: ${ev.liquidations.length}${ev.liquidations.map((l) => `, ${l.time}`).join("")}`);
  console.log(`addresses in the event window: ${users.length}; open loans: ${loans.length}; total debt ${fmtUsd(usd(debt, scalar))}`);
  console.log(`pool debt (every borrower, from d_supply): ${fmtUsd(usd(poolDebt, scalar))}; the event window found ${((100 * usd(debt, scalar)) / usd(poolDebt, scalar)).toFixed(1)}% of it`);
  console.log(`lowest HFs found: ${lowest.map((l) => `${l.hf} (${fmtUsd(l.debt_usd)})`).join(", ")}`);
  console.log(`borrowers: ${loans.length - contracts.length} G accounts, ${contracts.length} C contracts holding ${fmtUsd(usd(contractDebt, scalar))} (${((100 * usd(contractDebt, scalar)) / Math.max(usd(debt, scalar), 1e-9)).toFixed(1)}% of the debt found)`);
  for (const b of borrowers) console.log(`  ${b.type === "contract" ? "C" : "G"} ${b.user} HF ${b.hf} debt ${fmtUsd(b.debt_usd)}${"wasm" in b ? ` wasm ${b.wasm ?? "built-in"} name ${b.name ?? "-"} symbol ${b.symbol ?? "-"}` : ""}`);
  BANDS.forEach((b, i) => console.log(`  under HF ${fmtHf(b, 10_000_000n).slice(0, 4)}: ${under[i]!.count} loans, ${fmtUsd(usd(under[i]!.debt, scalar))} of debt`));
  console.log("Lower bound: the RPC keeps about 7 days of events, so loans untouched in that window are not counted.");
  const oracle_check = await oracleCheck(list);

  writeFileSync(OUT, `${JSON.stringify({
    pool: POOL, rpc: RPC_URL, ledger: snap.sequence, time: snapAt, positions_from_ledger: readFrom,
    event_window: { from_ledger: ev.first, from_time: ev.firstAt, to_ledger: ev.last, to_time: ev.lastAt, retention_ledgers: health.ledgerRetentionWindow, events: ev.counts, liquidation_fills: ev.liquidations },
    oracle: { contract: cfg.oracle, base, decimals }, reserves: assets,
    addresses: users.length, open_loans: loans.length, debt_usd: usd(debt, scalar), pool_debt_usd: usd(poolDebt, scalar), contract_debt_usd: usd(contractDebt, scalar), lowest_hf: lowest, borrowers,
    under: Object.fromEntries(BANDS.map((b, i) => [fmtHf(b, 10_000_000n).slice(0, 4), { loans: under[i]!.count, debt_usd: usd(under[i]!.debt, scalar) }])),
    loans_under_1_10: loans.filter((l) => l.hf < bands[0]!).map((l) => ({ user: l.user, hf: fmtHf(l.hf, scalar), debt_usd: usd(l.debt, scalar), collateral_usd: usd(l.collateral, scalar) })),
    oracle_check,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
  log(`wrote ${OUT}`);
}

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
