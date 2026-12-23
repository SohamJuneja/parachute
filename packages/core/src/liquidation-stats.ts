// Statistics over research/blend_mainnet_liquidations.csv (one row per Blend v2 and
// v2.1 mainnet user-liquidation fill, from Hubble; method in research/README.md).
// The web build runs this on the CSV (web/vite.config.ts), so the page never
// carries hand-copied numbers.

export type FillStats = {
  fills: number;
  auctions: number;
  /** first and last fill date, UTC, YYYY-MM-DD */
  first: string;
  last: string;
  /** median k (ledgers from the auction's start block to the fill); the mean of the two middle values for an even count */
  medianK: number;
  /** fills at k >= 200, where the lot is at its full size (auction.rs:207-226) */
  atOrPast200: number;
  /** atOrPast200 / fills, as a percentage with one decimal */
  shareAtOrPast200: string;
};

export type LiquidationStats = { all: FillStats; window: FillStats; windowLabel: string };

type Row = { user: string; auction_block: string; k: number; closed_at: string; yieldblox_window: string };

function parse(csv: string): Row[] {
  const lines = csv.trim().split(/\r?\n/);
  const head = lines[0]!.split(",");
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`liquidation CSV has no column ${name}`);
    return i;
  };
  const [user, block, k, closed, win, pool] = ["user", "auction_block", "k", "closed_at", "yieldblox_window", "pool"].map(col) as [number, number, number, number, number, number];
  return lines.slice(1).map((l) => {
    const f = l.split(",");
    return { user: `${f[pool]}/${f[user]}`, auction_block: f[block]!, k: Number(f[k]), closed_at: f[closed]!, yieldblox_window: f[win]! };
  });
}

function stats(rows: Row[]): FillStats {
  if (rows.length === 0) throw new Error("no fills");
  const ks = rows.map((r) => r.k).sort((a, b) => a - b);
  const mid = ks.length >> 1;
  const medianK = ks.length % 2 ? ks[mid]! : (ks[mid - 1]! + ks[mid]!) / 2;
  const dates = rows.map((r) => r.closed_at).sort();
  const past = ks.filter((k) => k >= 200).length;
  return {
    fills: rows.length,
    auctions: new Set(rows.map((r) => `${r.user}@${r.auction_block}`)).size,
    first: dates[0]!.slice(0, 10),
    last: dates.at(-1)!.slice(0, 10),
    medianK,
    atOrPast200: past,
    shareAtOrPast200: ((100 * past) / rows.length).toFixed(1),
  };
}

/** All fills, and the fills in the Feb 2026 YieldBlox window (`yieldblox_window=yes`). */
export function liquidationStats(csv: string): LiquidationStats {
  const rows = parse(csv);
  return { all: stats(rows), window: stats(rows.filter((r) => r.yieldblox_window === "yes")), windowLabel: "the Feb 2026 YieldBlox window" };
}
