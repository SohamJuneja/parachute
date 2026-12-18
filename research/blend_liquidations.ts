// Blend mainnet auction events from Stellar RPC getEvents.
//
//   node research/blend_liquidations.ts [rpc-url]
//
// Scans every ledger the RPC still retains (getHealth.oldestLedger to
// latestLedger) for the pool events "new_auction", "fill_auction" and
// "delete_auction" (blend-contracts-v2 v2.0.0, pool/src/events.rs:319-375),
// keeps only emitters that a Blend v2 or v2.1 pool factory reports as its pool
// (pool-factory/src/pool_factory.rs:118-121), and writes
//   research/raw_auction_events.json        every decoded event
//   research/blend_mainnet_liquidations.csv one row per type-0 fill
//
// Reads only. No keys, no transactions.

import { writeFileSync } from "node:fs";
import { Account, Address, Contract, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const RPC = process.argv[2] ?? "https://soroban-rpc.mainnet.stellar.gateway.fm";
const PASSPHRASE = "Public Global Stellar Network ; September 2015";
const server = new rpc.Server(RPC);

// docs.blend.capital/mainnet-deployments, sections "v2 Mainnet" and "v2.1 Mainnet"
const FACTORIES: Record<string, string> = {
  v2: "CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU",
  "v2.1": "CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL",
};
const NAMES = ["new_auction", "fill_auction", "delete_auction"] as const;
const OUT = new URL(".", import.meta.url);

type Ev = {
  name: string;
  pool: string;
  auctionType: number;
  user: string;
  ledger: number;
  closedAt: string;
  tx: string;
  id: string;
  data: unknown;
};

const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");

async function scan(start: number, end: number): Promise<Ev[]> {
  const out: Ev[] = [];
  const filters = NAMES.map((n) => ({ type: "contract" as const, topics: [[sym(n), "*", "*"]] }));
  const seen = new Set<string>();
  let req: rpc.Server.GetEventsRequest = { startLedger: start, endLedger: end, filters, limit: 1000 };
  for (;;) {
    const r = await server.getEvents(req);
    for (const e of r.events) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const topics = e.topic.map((t) => scValToNative(t));
      out.push({
        name: String(topics[0]),
        pool: e.contractId!.contractId(),
        auctionType: Number(topics[1]),
        user: String(topics[2]),
        ledger: e.ledger,
        closedAt: e.ledgerClosedAt,
        tx: e.txHash,
        id: e.id,
        data: scValToNative(e.value),
      });
    }
    // One request scans at most 10,000 ledgers on the providers tried, and the
    // cursor marks where it stopped (its high 32 bits are the ledger), so keep
    // paging until the cursor passes `end`, not until a short page.
    const at = Number(BigInt(r.cursor.split("-")[0]!) >> 32n);
    if (at >= end) break;
    req = { filters, limit: 1000, cursor: r.cursor };
  }
  return out;
}

async function view(contract: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
  // Simulation does not need the source account to exist or sign.
  const src = new Account("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7", "0");
  const tx = new TransactionBuilder(src, { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${method} on ${contract}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

async function main(): Promise<void> {
  const h = await server.getHealth();
  console.log(`RPC ${RPC}: ledgers ${h.oldestLedger}..${h.latestLedger}, retention window ${h.ledgerRetentionWindow}`);
  const start = h.oldestLedger + 10; // a little margin: the oldest ledger moves while we scan
  const events = await scan(start, h.latestLedger);
  console.log(`${events.length} auction events from ${new Set(events.map((e) => e.pool)).size} contracts`);

  const poolOf: Record<string, string | null> = {};
  for (const c of new Set(events.map((e) => e.pool))) {
    poolOf[c] = null;
    for (const [ver, f] of Object.entries(FACTORIES)) {
      if ((await view(f, "is_pool", [new Address(c).toScVal()])) === true) poolOf[c] = ver;
    }
    console.log(`  ${c}: ${poolOf[c] ? `Blend ${poolOf[c]} pool` : "not a Blend v2 pool"}`);
  }
  const blend = events.filter((e) => poolOf[e.pool]);
  // Per-contract summary of everything the topic filter matched, Blend v2 pool or not.
  const byContract: Record<string, Record<string, number>> = {};
  for (const e of events) {
    const m = (byContract[e.pool] ??= {});
    const k = `${e.name} type ${e.auctionType}`;
    m[k] = (m[k] ?? 0) + 1;
  }
  console.log(JSON.stringify(byContract, null, 1));
  const scan_ = { byContract, rpc: RPC, startLedger: start, endLedger: h.latestLedger, retention: h.ledgerRetentionWindow, factories: FACTORIES, poolOf };
  writeFileSync(new URL("raw_auction_events.json", OUT), JSON.stringify({ scan: scan_, events: blend }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));

  const count = (name: string, t: number) => blend.filter((e) => e.name === name && e.auctionType === t).length;
  for (const t of [0, 1, 2]) console.log(`type ${t}: new ${count("new_auction", t)}, fill ${count("fill_auction", t)}, delete ${count("delete_auction", t)}`);

  // fill_auction data: (filler, fill_percent: i128, filled AuctionData {bid, lot, block}) (events.rs:340-362)
  // The filled AuctionData keeps the auction's own block (auctions/auction.rs:198-201).
  const rows = blend
    .filter((e) => e.name === "fill_auction" && e.auctionType === 0)
    .map((e) => {
      const [filler, pct, a] = e.data as [string, bigint, { bid: Record<string, bigint>; lot: Record<string, bigint>; block: number }];
      const fmt = (m: Record<string, bigint>) => Object.entries(m).map(([k, v]) => `${k}:${v}`).join(";");
      return {
        pool: e.pool,
        pool_version: poolOf[e.pool],
        user: e.user,
        filler,
        auction_block: a.block,
        fill_ledger: e.ledger,
        k: e.ledger - a.block,
        fill_percent: pct.toString(),
        lot_btokens: fmt(a.lot),
        bid_dtokens: fmt(a.bid),
        closed_at: e.closedAt,
        tx: e.tx,
      };
    });
  const cols = Object.keys(rows[0] ?? { pool: 0, pool_version: 0, user: 0, filler: 0, auction_block: 0, fill_ledger: 0, k: 0, fill_percent: 0, lot_btokens: 0, bid_dtokens: 0, closed_at: 0, tx: 0 });
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => String((r as Record<string, unknown>)[c])).join(","))].join("\n") + "\n";
  writeFileSync(new URL("blend_mainnet_liquidations.csv", OUT), csv);
  console.log(`${rows.length} type-0 fills written`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

