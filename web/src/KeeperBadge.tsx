// "Public keeper: online, last heartbeat 34s ago, watching 3 loans", plus the
// rescues it has landed. Shown on the demo page and on /protect.
//
//   - Heartbeat: the keeper (npm run keeper:service, deploy/azure/) pays itself
//     1 stroop every 2 minutes with the memo "parachute: watching N"
//     (packages/core/src/heartbeat.ts). The badge reads the keeper's latest
//     transaction from Horizon testnet,
//     /accounts/{keeper}/transactions?order=desc&limit=1
//     (https://developers.stellar.org/docs/data/apis/horizon/api-reference/get-transactions-by-account-id).
//     If that one is a rescue or a price re-stamp, it looks back over the last
//     20 for the newest heartbeat. Red when the newest heartbeat is over 6
//     minutes old, or Horizon cannot be read.
//   - Rescues and fees: the "rescue" events whose keeper topic is this keeper
//     (rescuesByKeeper), from both guards the keeper watches: the demo pool's
//     (fees in PUSD) and Blend TestnetV2's (blendTestnetPool, fees in USDC).
//     Each from its guard's deploy ledger or the oldest ledger the RPC keeps
//     (about 7 days on testnet), whichever is later.
//
// The keeper's public key is deployments/public-keeper.json's `keeper`.

import { Contract, Networks } from "@stellar/stellar-sdk";
import { useEffect, useMemo, useState } from "react";
import { fmt7, HEARTBEAT_STALE_S, makeChain, mergeDeployment, parseHeartbeat, rescuesByKeeper, type StaticDeployment } from "@parachute/core";
import deploymentJson from "../../deployments/testnet.json";
import keeperConfig from "../../deployments/public-keeper.json";
import "./keeper-badge.css";

const HORIZON = "https://horizon-testnet.stellar.org";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const POLL_MS = 30_000;
const RESCUE_POLL_MS = 120_000;
const keeper: string | null = (keeperConfig as { keeper?: string }).keeper ?? null;
const st = mergeDeployment(deploymentJson as StaticDeployment);

type HorizonTx = { hash: string; created_at: string; memo_type: string; memo?: string };
type Beat = { at: number; watching: number } | { error: string } | null;
type Tally = { count: number; fees: bigint; partial: boolean; nextLedger: number };
type Rescues = { count: number; fees: { code: string; amount: bigint }[]; partial: boolean } | null;

/** The guards the public keeper watches, each with its fee asset (keeper-run.ts poolViews). */
const guards: { guard: string; code: string; st: typeof st }[] = [
  { guard: st.contracts.guard!, code: "PUSD", st },
  ...(st.blendTestnetPool ? [{ guard: st.blendTestnetPool.guard, code: "USDC", st: { ...st, contracts: { ...st.contracts, guard: st.blendTestnetPool.guard } } }] : []),
];

async function horizonTxs(limit: number): Promise<HorizonTx[]> {
  const r = await fetch(`${HORIZON}/accounts/${keeper}/transactions?order=desc&limit=${limit}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`Horizon HTTP ${r.status}`);
  return ((await r.json()) as { _embedded: { records: HorizonTx[] } })._embedded.records;
}

function newestBeat(txs: HorizonTx[]): { at: number; watching: number } | undefined {
  for (const t of txs) {
    const n = t.memo_type === "text" ? parseHeartbeat(t.memo) : undefined;
    if (n !== undefined) return { at: Date.parse(t.created_at), watching: n };
  }
  return undefined;
}

function ago(s: number): string {
  if (s < 120) return `${Math.max(0, Math.round(s))}s ago`;
  if (s < 7_200) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3_600)}h ago`;
}

export function KeeperBadge() {
  const [beat, setBeat] = useState<Beat>(null);
  const [rescues, setRescues] = useState<Rescues>(null);
  const [now, setNow] = useState(() => Date.now());
  const chain = useMemo(
    () => makeChain({ rpcUrl: st.network.rpc, passphrase: Networks.TESTNET, explorer: EXPLORER, log: () => {}, print: () => {}, warn: () => {} }),
    [],
  );

  useEffect(() => {
    if (!keeper) return;
    let live = true;
    const loadBeat = async () => {
      try {
        let b = newestBeat(await horizonTxs(1));
        if (!b) b = newestBeat(await horizonTxs(20));
        if (live) setBeat(b ?? { error: "no heartbeat in the last 20 transactions" });
      } catch (e) {
        if (live) setBeat({ error: e instanceof Error ? e.message : String(e) });
      }
    };
    const tallies = new Map<string, Tally>();
    const loadRescues = async () => {
      try {
        for (const g of guards) {
          let t = tallies.get(g.guard);
          if (!t) {
            const inst = await chain.server.getLedgerEntries(new Contract(g.guard).getFootprint());
            const deployed = inst.entries[0]?.lastModifiedLedgerSeq ?? 0;
            const oldest = (await chain.server.getHealth()).oldestLedger;
            t = { count: 0, fees: 0n, partial: deployed < oldest, nextLedger: Math.max(deployed, oldest) };
          }
          const r = await rescuesByKeeper(chain, g.st, keeper, t.nextLedger);
          tallies.set(g.guard, { ...t, count: t.count + r.lines.length, fees: t.fees + r.lines.reduce((s, l) => s + l.fee, 0n), nextLedger: r.nextLedger });
        }
        const all = guards.map((g) => ({ g, t: tallies.get(g.guard)! }));
        if (live)
          setRescues({
            count: all.reduce((n, x) => n + x.t.count, 0),
            fees: all.filter((x) => x.t.fees > 0n).map((x) => ({ code: x.g.code, amount: x.t.fees })),
            partial: all.some((x) => x.t.partial),
          });
      } catch {
        // The heartbeat line still shows; rescues are filled in on a later poll.
      }
    };
    void loadBeat();
    void loadRescues();
    const p1 = setInterval(() => void loadBeat(), POLL_MS);
    const p2 = setInterval(() => void loadRescues(), RESCUE_POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      live = false;
      clearInterval(p1);
      clearInterval(p2);
      clearInterval(tick);
    };
  }, [chain]);

  if (!keeper) return null;
  let tone = "wait";
  let text = "Public keeper: checking...";
  if (beat && "error" in beat) {
    tone = "bad";
    text = `Public keeper: offline (${beat.error})`;
  } else if (beat) {
    const age = (now - beat.at) / 1000;
    const stale = age > HEARTBEAT_STALE_S;
    tone = stale ? "bad" : "ok";
    text = `Public keeper: ${stale ? "offline" : "online"}, last heartbeat ${ago(age)}, watching ${beat.watching} loan${beat.watching === 1 ? "" : "s"}`;
  }
  const done = rescues
    ? `${rescues.count} rescue${rescues.count === 1 ? "" : "s"}, ${rescues.fees.length ? rescues.fees.map((f) => `${fmt7(f.amount)} ${f.code}`).join(" + ") : "0"} in fees${rescues.partial ? " (last 7 days)" : ""}`
    : null;
  return (
    <a
      className={`keeper-badge ${tone}`}
      href={`${EXPLORER}/account/${keeper}`}
      target="_blank"
      rel="noreferrer"
      data-testid="keeper-badge"
      data-tone={tone}
      title="The public keeper's account on stellar.expert. Anyone can run a keeper."
    >
      <span className="dot" aria-hidden="true" />
      <span>{text}</span>
      {done && <span className="keeper-rescues" data-testid="keeper-rescues">{done}</span>}
    </a>
  );
}
