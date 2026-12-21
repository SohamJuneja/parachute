// Turns decoded Blend auction events (research/hubble_decode.ts) into
// research/blend_mainnet_liquidations.csv and prints the k and loss statistics.
//
//   node research/hubble_analyze.ts <events json> <contract_data json> <csv out>
//
// Loss as a share of the bid, per user liquidation fill, from the auction mirror
// (packages/core/src/auction.ts, Blend pool/src/auctions/auction.rs:207-226):
//   loss = incentive * lotMod(k) / bidMod(k) - 1
// Blend sizes the full lot so that its value is bid value * incentive
// (user_liquidation_auction.rs:110-130), with
//   incentive = 1 + (1 - avg_cf / avg_lf) / 2, avg_lf being the mean of 1 / l_factor,
// which for one lot asset and one bid asset is 1 + (1 - c_factor * l_factor) / 2.
// Assumptions, all stated in research/README.md: prices unchanged between creation
// and fill (k <= ~200 ledgers, ~17 minutes), the lot not capped at all collateral,
// and the reserve config in contract_data_current in force at the fill (checked:
// fills before the config's last change get no incentive).
import { readFileSync, writeFileSync } from "node:fs";
import { modifiers, SCALAR_7 } from "../packages/core/src/auction.ts";

const [evFile, cfgFile, csvOut] = process.argv.slice(2);
type Ev = { name: string; type: number; pool: string; user: string; ledger: number; closed_at: string; tx: string; filler?: string; fill_percent?: string; block?: number; bid?: Record<string, string>; lot?: Record<string, string> };
const evs = JSON.parse(readFileSync(evFile!, "utf8")) as Ev[];
const cfgRows = JSON.parse(readFileSync(cfgFile!, "utf8")) as { contract_id: string; k: string; v: string; ledger_sequence: string }[];

const V21_POOLS = new Set(["CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO"]);
// YieldBlox incident: pool CCCCIQ..., drain on 2026-02-22 UTC, pool frozen by its DAO on 2026-02-24.
const YB_FROM = "2026-02-21", YB_TO = "2026-02-25";

const cfg = new Map<string, { cf: number; lf: number; since: number }>();
const sym = new Map<string, string>();
for (const r of cfgRows) {
  const k = JSON.parse(r.k), v = JSON.parse(r.v);
  if (k.vec?.[0]?.symbol === "ResConfig") {
    const f = Object.fromEntries(v.map.map((e: any) => [e.key.symbol, e.val]));
    cfg.set(`${r.contract_id}|${k.vec[1].address}`, { cf: f.c_factor.u32 / 1e7, lf: f.l_factor.u32 / 1e7, since: Number(r.ledger_sequence) });
  } else if (k === "ledger_key_contract_instance") {
    const st = v.contract_instance?.storage ?? [];
    for (const e of st) {
      const key = JSON.stringify(e.key);
      if (key.includes("METADATA")) {
        const m = Object.fromEntries(e.val.map.map((x: any) => [x.key.symbol, x.val]));
        if (m.symbol?.string) sym.set(r.contract_id, m.symbol.string);
      }
    }
  }
}
const name = (a: string) => sym.get(a) ?? a.slice(0, 6);
const toks = (m: Record<string, string> = {}) => Object.entries(m).map(([a, n]) => `${name(a)}:${(Number(n) / 1e7).toFixed(7)}`).join(";");

function incentive(e: Ev): number | undefined {
  const lots = Object.keys(e.lot ?? {}), bids = Object.keys(e.bid ?? {});
  if (!lots.length || !bids.length) return undefined;
  const cfs = lots.map((a) => cfg.get(`${e.pool}|${a}`)), lfs = bids.map((a) => cfg.get(`${e.pool}|${a}`));
  if ([...cfs, ...lfs].some((c) => !c || c.since > e.ledger)) return undefined; // config changed after this fill
  const cf = new Set(cfs.map((c) => c!.cf)), lf = new Set(lfs.map((c) => c!.lf));
  if (cf.size !== 1 || lf.size !== 1) return undefined; // mixed factors need USD weights
  return 1 + (1 - [...cf][0]! * [...lf][0]!) / 2;
}

const fills = evs.filter((e) => e.name === "fill_auction" && e.type === 0);
type Out = Ev & { k: number; inc?: number; loss?: number; yb: boolean };
const out: Out[] = fills.map((e) => {
  const k = e.ledger - e.block!;
  const inc = incentive(e);
  const m = modifiers(k);
  const loss = inc !== undefined && m.bid > 0n ? (inc * Number(m.lot)) / Number(m.bid) - 1 : undefined;
  return { ...e, k, inc, loss, yb: e.pool.startsWith("CCCCIQ") && e.closed_at >= YB_FROM && e.closed_at < YB_TO };
});

const header = "pool,pool_version,user,filler,auction_block,fill_ledger,k,fill_percent,lot_btokens,bid_dtokens,closed_at,tx,incentive,loss_pct_of_bid,yieldblox_window";
const lines = out.map((o) => [o.pool, V21_POOLS.has(o.pool) ? "v2.1" : "v2", o.user, o.filler, o.block, o.ledger, o.k, o.fill_percent, toks(o.lot), toks(o.bid), o.closed_at, o.tx,
  o.inc?.toFixed(6) ?? "", o.loss !== undefined ? (o.loss * 100).toFixed(3) : "", o.yb ? "yes" : "no"].join(","));
writeFileSync(csvOut!, [header, ...lines].join("\n") + "\n");

const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); const i = (s.length - 1) * p; const lo = Math.floor(i); return s[lo]! + (s[Math.ceil(i)]! - s[lo]!) * (i - lo); };
function stats(label: string, set: Out[]) {
  if (!set.length) return console.log(`\n${label}: 0 fills`);
  const ks = set.map((o) => o.k), ls = set.filter((o) => o.loss !== undefined).map((o) => o.loss! * 100);
  const auctions = new Set(set.map((o) => `${o.pool}|${o.user}|${o.block}`));
  console.log(`\n${label}: ${set.length} fills of ${auctions.size} auctions, ${set[0]!.closed_at} to ${set.at(-1)!.closed_at} UTC`);
  console.log(`  pools: ${JSON.stringify(set.reduce((c, o) => ((c[o.pool.slice(0, 6)] = (c[o.pool.slice(0, 6)] ?? 0) + 1), c), {} as Record<string, number>))}`);
  console.log(`  k: min ${Math.min(...ks)}  p25 ${q(ks, 0.25)}  median ${q(ks, 0.5)}  p75 ${q(ks, 0.75)}  max ${Math.max(...ks)}  share k>=200 ${((100 * ks.filter((k) => k >= 200).length) / ks.length).toFixed(1)}%  k>=400 (bid 0) ${ks.filter((k) => k >= 400).length}`);
  console.log(`  full fills (100%): ${set.filter((o) => o.fill_percent === "100").length}`);
  if (ls.length) console.log(`  loss % of bid (${ls.length} fills with a known incentive): min ${Math.min(...ls).toFixed(2)}  p25 ${q(ls, 0.25).toFixed(2)}  median ${q(ls, 0.5).toFixed(2)}  p75 ${q(ls, 0.75).toFixed(2)}  max ${Math.max(...ls).toFixed(2)}`);
  const incs = set.filter((o) => o.inc !== undefined).map((o) => o.inc!);
  if (incs.length) console.log(`  incentive: min ${Math.min(...incs).toFixed(4)}  median ${q(incs, 0.5).toFixed(4)}  max ${Math.max(...incs).toFixed(4)}`);
  console.log(`  no incentive: ${set.filter((o) => o.inc === undefined).length} (mixed factors ${set.filter((o) => o.inc === undefined && Object.keys(o.lot ?? {}).length && Object.keys(o.bid ?? {}).length).length}, empty bid or lot ${set.filter((o) => !Object.keys(o.lot ?? {}).length || !Object.keys(o.bid ?? {}).length).length})`);
}
const kinds = evs.reduce((c, e) => ((c[`${e.name} type ${e.type}`] = (c[`${e.name} type ${e.type}`] ?? 0) + 1), c), {} as Record<string, number>);
console.log("events:", kinds);
stats("ALL user liquidation fills", out);
stats("EXCLUDING YieldBlox window", out.filter((o) => !o.yb));
stats(`YieldBlox window (pool CCCCIQ, ${YB_FROM} to ${YB_TO})`, out.filter((o) => o.yb));
const bd = evs.filter((e) => e.name === "fill_auction" && e.type === 1);
console.log(`\nbad debt fills (type 1): ${bd.length}${bd.length ? `, ${bd[0]!.closed_at} to ${bd.at(-1)!.closed_at}` : ""}`);
console.log(`symbols resolved: ${[...sym.entries()].map(([a, s]) => `${a.slice(0, 6)}=${s}`).join(" ")}`);
