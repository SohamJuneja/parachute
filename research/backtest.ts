// npm run backtest            (reads the committed price cache, no network)
// npm run backtest -- --fetch (rebuilds research/backtest_prices.json first)
//
// What a Parachute rescue would have cost the borrowers that Blend v2 mainnet
// liquidated, next to what the liquidation discount cost them. Hypothetical:
// it assumes each borrower had kept a reserve inside a Parachute account and a
// keeper was live. research/backtest.md has the method and the caveats.
//
// Input: research/blend_mainnet_liquidations.csv only, the 243 fills with a
// reconstructed auction incentive (research/README.md, "Loss as a % of bid").
// The CSV has no prices, so the debt side of each fill is valued in USD with
// daily prices from two free public APIs that need no key:
//   - Kraken public OHLC, pairs XLMUSD and USDCUSD, daily VWAP
//     (https://docs.kraken.com/api/docs/rest-api/get-ohlc-data). Kraken returns
//     only the last 720 days, which is why the cache is committed.
//   - SDF's public Horizon, trade_aggregations on the SDEX against Circle USDC,
//     one-day buckets, average price
//     (https://developers.stellar.org/docs/data/apis/horizon/api-reference/list-trade-aggregations).
//     Its history starts at ledger 59,892,481 (2025-11-17), so Stellar assets
//     other than XLM have no price before that.
// Asset issuers are the ones in each reserve's SAC metadata
// (research/hubble_reserve_configs.json).

import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { EST_RESCUE_NETWORK_FEE, feeBps, HF_FLOOR, rescueWorth } from "../packages/core/src/index.ts";

const DIR = new URL(".", import.meta.url);
const CSV = new URL("blend_mainnet_liquidations.csv", DIR);
const CACHE = new URL("backtest_prices.json", DIR);
const OUT = new URL("backtest_fills.csv", DIR);
/** A file's path from the repo root with forward slashes, the same on Windows and elsewhere (URL.pathname gives "/E:/..." on Windows). */
const shown = (u: URL): string => relative(fileURLToPath(new URL("..", DIR)), fileURLToPath(u)).split("\\").join("/");

const TRIGGER = 10_500_000n; // HF 1.05, 7 decimals
const BPS_AT_TRIGGER = feeBps(TRIGGER, TRIGGER); // 25 (contracts/guard/src/fee.rs)
const BPS_MAX = feeBps(HF_FLOOR, TRIGGER); // 200
/** Look back this many days for an SDEX price when an asset did not trade on the fill's day. */
const LOOKBACK_DAYS = 7;

const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
/** Classic assets behind the reserves, from their SAC metadata (code:issuer). */
const ISSUERS: Record<string, string> = {
  USDC: USDC_ISSUER,
  EURC: "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2",
  AQUA: "GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA",
  CETES: "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC",
  USTRY: "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC",
  PYUSD: "GDQE7IXJ4HUHV6RQHIUPRJSEZE4DRS5WY577O2FY6YQ5LVWZ7JZTU2V5",
  oUSD: "GBIWJGAOSFC4KUPHXM573TKTWHMI7VW7D4GCHYZYH243Q6HVBV7ORBIT",
  USDx: "GAVH5ZWACAY2PHPUG4FL3LHHJIYIHOFPSIUGM2KHK25CJWXHAV6QKDMN",
  EURx: "GAVH5ZWACAY2PHPUG4FL3LHHJIYIHOFPSIUGM2KHK25CJWXHAV6QKDMN",
  GBPx: "GAVH5ZWACAY2PHPUG4FL3LHHJIYIHOFPSIUGM2KHK25CJWXHAV6QKDMN",
  USDGLO: "GBBS25EGYQPGEZCGCFBKG4OAGFXU6DSOQBGTHELLJT3HZXZJ34HWS6XV",
};

type Fill = {
  tx: string;
  pool: string;
  day: string;
  k: number;
  lot: [string, number][];
  bid: [string, number][];
  incentive: number;
  lossPct: number;
  feb2026: boolean;
};

/** day (YYYY-MM-DD) to price in USD */
type Series = Record<string, number>;
type Cache = { fetchedAt: string; sources: Record<string, string>; kraken: Record<string, Series>; sdexUsdc: Record<string, Series> };

const DAY_MS = 86_400_000;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number): string => dayOf(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS);

function loadFills(): Fill[] {
  const lines = readFileSync(CSV, "utf8").trim().split(/\r?\n/);
  const head = lines[0]!.split(",");
  const toks = (s: string): [string, number][] => (s ? s.split(";").map((t) => [t.split(":")[0]!, Number(t.split(":")[1])]) : []);
  return lines
    .slice(1)
    .map((l) => Object.fromEntries(l.split(",").map((v, i) => [head[i]!, v])) as Record<string, string>)
    .filter((r) => r.incentive !== "")
    .map((r) => ({
      tx: r.tx!,
      pool: r.pool!,
      day: r.closed_at!.slice(0, 10),
      k: Number(r.k),
      lot: toks(r.lot_btokens!),
      bid: toks(r.bid_dtokens!),
      incentive: Number(r.incentive),
      lossPct: Number(r.loss_pct_of_bid),
      feb2026: r.yieldblox_window === "yes",
    }));
}

// ---------- prices ----------

async function getJson(url: string): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await fetch(url);
    if (r.ok) return r.json();
    if (i >= 3) throw new Error(`${url}: HTTP ${r.status}`);
    await new Promise((s) => setTimeout(s, 2_000 * (i + 1)));
  }
}

async function krakenDaily(pair: string, days: Set<string>): Promise<Series> {
  const j = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=1440`);
  if (j.error?.length) throw new Error(`Kraken ${pair}: ${j.error.join(", ")}`);
  const rows = Object.entries(j.result).find(([k]) => k !== "last")![1] as [number, string, string, string, string, string, string, number][];
  const out: Series = {};
  for (const [t, , , , close, vwap] of rows) {
    const d = dayOf(t * 1000);
    if (days.has(d)) out[d] = Number(vwap) > 0 ? Number(vwap) : Number(close);
  }
  const missing = [...days].filter((d) => !(d in out));
  if (missing.length) throw new Error(`Kraken ${pair} has no candle for ${missing.join(", ")} (it keeps only the last 720 days; use the committed cache)`);
  return out;
}

/** SDEX average price of `code` in USDC per UTC day, for every day in [from, to] with trades. */
async function sdexDaily(code: string, from: string, to: string): Promise<Series> {
  const base = `base_asset_type=${code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12"}&base_asset_code=${code}&base_asset_issuer=${ISSUERS[code]}`;
  const counter = `counter_asset_type=credit_alphanum4&counter_asset_code=USDC&counter_asset_issuer=${USDC_ISSUER}`;
  let url = `https://horizon.stellar.org/trade_aggregations?${base}&${counter}&resolution=${DAY_MS}&start_time=${Date.parse(`${from}T00:00:00Z`)}&end_time=${Date.parse(`${to}T00:00:00Z`) + DAY_MS}&limit=200&order=asc`;
  const out: Series = {};
  for (;;) {
    const j = await getJson(url);
    const recs = j._embedded.records as { timestamp: string; avg: string; trade_count: string }[];
    for (const r of recs) out[dayOf(Number(r.timestamp))] = Number(r.avg);
    if (recs.length < 200) return out;
    url = j._links.next.href;
  }
}

async function fetchCache(fills: Fill[]): Promise<Cache> {
  const days = new Set(fills.map((f) => f.day));
  const kraken = { XLMUSD: await krakenDaily("XLMUSD", days), USDCUSD: await krakenDaily("USDCUSD", days) };
  const sdexUsdc: Record<string, Series> = {};
  const codes = new Set(fills.flatMap((f) => [...f.bid, ...f.lot].map(([a]) => a)).filter((a) => a !== "native" && a !== "USDC"));
  for (const code of [...codes].sort()) {
    const ds = fills.filter((f) => [...f.bid, ...f.lot].some(([a]) => a === code)).map((f) => f.day).sort();
    const all = await sdexDaily(code, addDays(ds[0]!, -LOOKBACK_DAYS), ds.at(-1)!);
    // keep only the days a fill can use: its own day and the lookback before it
    const keep = new Set(ds.flatMap((d) => Array.from({ length: LOOKBACK_DAYS + 1 }, (_, i) => addDays(d, -i))));
    sdexUsdc[code] = Object.fromEntries(Object.entries(all).filter(([d]) => keep.has(d)));
  }
  return {
    fetchedAt: new Date().toISOString(),
    sources: {
      kraken: "https://api.kraken.com/0/public/OHLC?pair=<PAIR>&interval=1440 (daily VWAP, close when VWAP is 0)",
      sdexUsdc: `https://horizon.stellar.org/trade_aggregations, base <CODE:ISSUER>, counter USDC:${USDC_ISSUER}, resolution ${DAY_MS} (field avg)`,
    },
    kraken,
    sdexUsdc,
  };
}

/** USD price of `asset` on `day`, or null when no source has one. */
function priceOn(c: Cache, asset: string, day: string): number | null {
  if (asset === "native") return c.kraken.XLMUSD![day] ?? null;
  const usdc = c.kraken.USDCUSD![day];
  if (usdc === undefined) return null;
  if (asset === "USDC") return usdc;
  const s = c.sdexUsdc[asset] ?? {};
  for (let i = 0; i <= LOOKBACK_DAYS; i++) {
    const p = s[addDays(day, -i)];
    if (p !== undefined) return p * usdc;
  }
  return null;
}

// ---------- the backtest ----------

type Row = Fill & { debtUsd: number; valuedBy: "bid" | "lot"; lossUsd: number; feeTrigger: number; feeMax: number; dust: boolean };

const sumUsd = (c: Cache, toks: [string, number][], day: string): number | null => {
  let t = 0;
  for (const [a, n] of toks) {
    const p = priceOn(c, a, day);
    if (p === null) return null;
    t += n * p;
  }
  return t;
};

function evaluate(c: Cache, f: Fill): Row | null {
  // Debt cleared by the fill, in USD: the bid's dTokens at d_rate 1 (a lower
  // bound, see backtest.md). When a bid asset has no price that day, the lot is
  // valued instead and the bid is lot / (1 + loss), the same relation the
  // loss % comes from.
  let debtUsd = sumUsd(c, f.bid, f.day);
  let valuedBy: Row["valuedBy"] = "bid";
  if (debtUsd === null) {
    const lot = sumUsd(c, f.lot, f.day);
    if (lot === null) return null;
    debtUsd = lot / (1 + f.lossPct / 100);
    valuedBy = "lot";
  }
  const feeTrigger = (debtUsd * Number(BPS_AT_TRIGGER)) / 10_000;
  const feeMax = (debtUsd * Number(BPS_MAX)) / 10_000;
  // The keeper skips a rescue whose fee is under 1.5x its network fee (economics.ts).
  const xlm = c.kraken.XLMUSD![f.day]!;
  const w = rescueWorth(BigInt(Math.floor(feeTrigger * 1e7)), EST_RESCUE_NETWORK_FEE, BigInt(Math.round(xlm * 1e7)), 10_000_000n);
  return { ...f, debtUsd, valuedBy, lossUsd: (debtUsd * f.lossPct) / 100, feeTrigger, feeMax, dust: !w.worth };
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const usd = (v: number): string => {
  const a = Math.abs(v);
  const s = a >= 100 ? Math.round(a).toLocaleString("en-US") : a >= 1 ? a.toFixed(2) : a.toFixed(4);
  return `${v < 0 ? "-" : ""}$${s}`;
};

function summary(label: string, rows: Row[]): string[] {
  const t = (k: keyof Row) => rows.reduce((a, r) => a + (r[k] as number), 0);
  const m = (k: keyof Row) => median(rows.map((r) => r[k] as number));
  return [
    label,
    String(rows.length),
    usd(t("debtUsd")),
    usd(t("lossUsd")),
    usd(m("lossUsd")),
    usd(t("feeTrigger")),
    usd(m("feeTrigger")),
    usd(t("feeMax")),
    usd(m("feeMax")),
    `${(t("lossUsd") / t("feeTrigger")).toFixed(1)}x`,
    `${(t("lossUsd") / t("feeMax")).toFixed(1)}x`,
  ];
}

async function main(): Promise<void> {
  const fills = loadFills();
  let cache: Cache;
  if (process.argv.includes("--fetch")) {
    cache = await fetchCache(fills);
    writeFileSync(CACHE, JSON.stringify(cache, null, 1) + "\n");
    console.log(`wrote ${shown(CACHE)}`);
  } else cache = JSON.parse(readFileSync(CACHE, "utf8")) as Cache;

  const rows: Row[] = [];
  const unpriced: Fill[] = [];
  for (const f of fills) {
    const r = evaluate(cache, f);
    if (r) rows.push(r);
    else unpriced.push(f);
  }
  const head = ["", "fills", "debt cleared", "borrower loss, total", "loss, median per fill", `rescue fee at ${BPS_AT_TRIGGER} bps, total`, "median", `rescue fee at ${BPS_MAX} bps, total`, "median", "loss / fee at trigger", `loss / fee at ${BPS_MAX} bps`];
  const table = [
    head,
    head.map(() => "---"),
    summary("All fills", rows),
    summary("Outside the Feb 2026 window", rows.filter((r) => !r.feb2026)),
    summary("Feb 2026 window", rows.filter((r) => r.feb2026)),
  ];
  console.log(`\nprices: ${cache.fetchedAt.slice(0, 10)} cache; ${fills.length} fills with an incentive, ${rows.length} priced, ${unpriced.length} not priced`);
  console.log(table.map((r) => `| ${r.join(" | ")} |`).join("\n"));

  const byLot = rows.filter((r) => r.valuedBy === "lot");
  const neg = rows.filter((r) => r.lossUsd < 0);
  const dust = rows.filter((r) => r.dust);
  const over = rows.filter((r) => r.lossPct > 100);
  console.log(`\nvalued on the lot side (bid asset had no price that day): ${byLot.length} (${[...new Set(byLot.flatMap((r) => r.bid.map(([a]) => a)))].join(", ")})`);
  console.log(`negative loss (prices moved between auction start and fill): ${neg.length}, ${usd(neg.reduce((a, r) => a + r.lossUsd, 0))} in total`);
  console.log(`loss above 100% of the debt (late fills, k >= ${Math.min(...over.map((r) => r.k))}): ${over.length}, ${usd(over.reduce((a, r) => a + r.lossUsd, 0))} of the loss`);
  console.log(`a ${BPS_AT_TRIGGER} bps fee under 1.5x the network fee (our keeper would skip): ${dust.length} fills, ${usd(dust.reduce((a, r) => a + r.lossUsd, 0))} of the loss`);
  const cheaper = (k: "feeTrigger" | "feeMax") => rows.filter((r) => r.lossUsd < r[k]).length;
  console.log(`fills where the liquidation cost the borrower less than the rescue fee: ${cheaper("feeTrigger")} at ${BPS_AT_TRIGGER} bps, ${cheaper("feeMax")} at ${BPS_MAX} bps`);
  const top = [...rows].sort((a, b) => b.lossUsd - a.lossUsd).slice(0, 5);
  console.log(`largest losses: ${top.map((r) => `${usd(r.lossUsd)} (${r.day}, k ${r.k}, ${r.lossPct}%)`).join("; ")}`);
  const top5 = top.reduce((a, r) => a + r.lossUsd, 0);
  console.log(`the 5 largest are ${((100 * top5) / rows.reduce((a, r) => a + r.lossUsd, 0)).toFixed(1)}% of the total loss`);
  if (unpriced.length) console.log(`not priced: ${unpriced.map((f) => `${f.tx.slice(0, 8)} ${f.day}`).join(", ")}`);

  const cols = ["tx", "day", "pool", "k", "feb2026", "bid_dtokens", "lot_btokens", "valued_by", "debt_usd", "loss_pct", "loss_usd", "fee_25bps_usd", "fee_200bps_usd", "keeper_would_skip"];
  const fmtT = (t: [string, number][]) => t.map(([a, n]) => `${a}:${n}`).join(";");
  const csv = [
    cols.join(","),
    ...rows.map((r) =>
      [r.tx, r.day, r.pool, r.k, r.feb2026 ? "yes" : "no", fmtT(r.bid), fmtT(r.lot), r.valuedBy, r.debtUsd.toFixed(4), r.lossPct, r.lossUsd.toFixed(4), r.feeTrigger.toFixed(4), r.feeMax.toFixed(4), r.dust ? "yes" : "no"].join(","),
    ),
  ].join("\n");
  writeFileSync(OUT, csv + "\n");
  console.log(`\nper fill: ${shown(OUT)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
