// npm run ledger-time [-- N]
//
// Measures the testnet ledger close time over the last N ledgers (default 20)
// from RPC getLedgers (ledgerCloseTime, unix seconds; rpc/api.d.ts:680-686 in
// @stellar/stellar-sdk 17.4.0). Per-ledger gaps are whole seconds because the
// close time is; the mean over N ledgers is (t_last - t_first) / N.

import { server } from "./lib/net.ts";

async function main(): Promise<void> {
  const n = Number(process.argv[2] ?? 20);
  const latest = (await server.getLatestLedger()).sequence;
  const start = latest - n;
  const res = await server.getLedgers({ startLedger: start, pagination: { limit: n + 1 } });
  const ledgers = res.ledgers.filter((l) => l.sequence <= latest).slice(0, n + 1);
  if (ledgers.length !== n + 1) throw new Error(`got ${ledgers.length} ledgers, wanted ${n + 1}`);
  const t = ledgers.map((l) => Number(l.ledgerCloseTime));
  const gaps = t.slice(1).map((v, i) => v - t[i]!);
  const mean = (t[n]! - t[0]!) / n;
  console.log(`ledgers ${ledgers[0]!.sequence}..${ledgers[n]!.sequence} (${n} intervals)`);
  console.log(`close times ${new Date(t[0]! * 1000).toISOString()} .. ${new Date(t[n]! * 1000).toISOString()}`);
  console.log(`gaps (s): ${gaps.join(" ")}`);
  console.log(`mean ${mean.toFixed(2)} s, min ${Math.min(...gaps)} s, max ${Math.max(...gaps)} s`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
