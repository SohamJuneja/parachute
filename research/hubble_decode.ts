// Decodes the Hubble rows (research/hubble_query.sql, one JSON file per date window)
// into Blend auction events, using the layout in pool/src/events.rs:319-375 (v2.0.0):
//   new_auction    topics [sym, auction_type u32, user]  data [percent u32, AuctionData]
//   fill_auction   topics [sym, auction_type u32, user]  data [filler, fill_percent i128, AuctionData]
//   delete_auction topics [sym, auction_type u32, user]  data void
// AuctionData {bid, lot, block} (auction.rs:38-58); the filled data keeps the original block.
//
//   node research/hubble_decode.ts <dir with window json files> <out events json>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Row = { contract_id: string; ledger_sequence: string; closed_at: string; transaction_hash: string; successful: string; topics: string; data: string };
type Val = any;
export type Tokens = Record<string, string>;
export type Ev = {
  name: string; type: number; pool: string; user: string; ledger: number; closed_at: string; tx: string;
  percent?: number; filler?: string; fill_percent?: string; block?: number; bid?: Tokens; lot?: Tokens;
};

const map = (v: Val): Tokens => Object.fromEntries((v.map ?? []).map((e: Val) => [e.key.address, e.val.i128]));
function auctionData(v: Val): { bid: Tokens; lot: Tokens; block: number } {
  const f = Object.fromEntries(v.map.map((e: Val) => [e.key.symbol, e.val]));
  return { bid: map(f.bid), lot: map(f.lot), block: f.block.u32 };
}

const [dir, out] = process.argv.slice(2);
const seen = new Set<string>();
const evs: Ev[] = [];
let rows = 0, dupes = 0, failed = 0;
for (const f of readdirSync(dir!).filter((f) => /^\d{4}-\d{2}(-\d{2})?\.json$/.test(f)).sort()) {
  for (const r of JSON.parse(readFileSync(join(dir!, f), "utf8")) as Row[]) {
    rows++;
    const key = [r.transaction_hash, r.ledger_sequence, r.topics, r.data].join("|");
    if (seen.has(key)) { dupes++; continue; }
    seen.add(key);
    if (r.successful !== "true") { failed++; continue; }
    const t = JSON.parse(r.topics) as Val[];
    const name = t[0].symbol as string;
    if (!["new_auction", "fill_auction", "delete_auction"].includes(name)) continue;
    const e: Ev = { name, type: t[1].u32, pool: r.contract_id, user: t[2].address, ledger: Number(r.ledger_sequence), closed_at: r.closed_at, tx: r.transaction_hash };
    const d = JSON.parse(r.data) as Val;
    if (name === "new_auction") Object.assign(e, { percent: d.vec[0].u32 }, auctionData(d.vec[1]));
    if (name === "fill_auction") Object.assign(e, { filler: d.vec[0].address, fill_percent: d.vec[1].i128 }, auctionData(d.vec[2]));
    evs.push(e);
  }
}
evs.sort((a, b) => a.ledger - b.ledger);
writeFileSync(out!, JSON.stringify(evs));
const c: Record<string, number> = {};
for (const e of evs) c[`${e.name} type ${e.type}`] = (c[`${e.name} type ${e.type}`] ?? 0) + 1;
console.log({ rows, dupes, failed, events: evs.length, ...c });
