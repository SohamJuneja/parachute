// "2 keepers watching 3 loans (mostly demo and test loans), heartbeats 34s and
// 1m ago", plus the rescues
// they have landed, each counted under the keeper that landed it. Shown on the
// demo page and on /protect.
//
//   - Keepers: deployments/public-keeper.json lists them (core publicKeepers):
//     two copies of npm run keeper:service on Azure VMs in different regions
//     (deploy/azure/, KEEPER=1 and KEEPER=2), each with its own key.
//   - Heartbeat: each keeper pays itself 1 stroop every 2 minutes with the memo
//     "parachute: watching N" (packages/core/src/heartbeat.ts). The badge reads
//     each keeper's latest transaction from Horizon testnet,
//     /accounts/{keeper}/transactions?order=desc&limit=1
//     (https://developers.stellar.org/docs/data/apis/horizon/api-reference/get-transactions-by-account-id).
//     If that one is a rescue or a price re-stamp, it looks back over the last
//     20 for the newest heartbeat. A keeper is offline when its newest
//     heartbeat is over 6 minutes old, or Horizon cannot be read. Green when
//     all are online, amber when some are, red when none is (core keepersLine).
//   - Rescues and fees: every "rescue" event (allRescues) from both guards the
//     keepers watch: the demo pool's (fees in PUSD) and Blend TestnetV2's
//     (blendTestnetPool, fees in USDC), counted under the listed keeper in the
//     event's keeper topic; rescues by anyone else are left out. Each from its
//     guard's deploy ledger or the oldest ledger the RPC keeps (about 7 days on
//     testnet), whichever is later.

import { Contract, Networks } from "@stellar/stellar-sdk";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { allRescues, fmt7, type KeeperBeat, keepersLine, makeChain, mergeDeployment, parseHeartbeat, publicKeepers, type StaticDeployment } from "@parachute/core";
import deploymentJson from "../../deployments/testnet.json";
import keeperConfig from "../../deployments/public-keeper.json";
import "./keeper-badge.css";

const HORIZON = "https://horizon-testnet.stellar.org";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const POLL_MS = 30_000;
const RESCUE_POLL_MS = 120_000;
const keepers = publicKeepers(keeperConfig);
const st = mergeDeployment(deploymentJson as StaticDeployment);

type HorizonTx = { hash: string; created_at: string; memo_type: string; memo?: string };
/** Per guard: rescues counted so far, per listed keeper, and where the next scan starts. */
type Tally = { count: Map<string, number>; fees: bigint; partial: boolean; nextLedger: number };
type Rescues = { perKeeper: { name: string; count: number }[]; fees: { code: string; amount: bigint }[]; partial: boolean } | null;

/** The guards the public keepers watch, each with its fee asset (keeper-run.ts poolViews). */
const guards: { guard: string; code: string; st: typeof st }[] = [
  { guard: st.contracts.guard!, code: "PUSD", st },
  ...(st.blendTestnetPool ? [{ guard: st.blendTestnetPool.guard, code: "USDC", st: { ...st, contracts: { ...st.contracts, guard: st.blendTestnetPool.guard } } }] : []),
];

async function horizonTxs(account: string, limit: number): Promise<HorizonTx[]> {
  const r = await fetch(`${HORIZON}/accounts/${account}/transactions?order=desc&limit=${limit}`, { cache: "no-store" });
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

async function readBeat(k: { name: string; keeper: string }): Promise<KeeperBeat> {
  try {
    const b = newestBeat(await horizonTxs(k.keeper, 1)) ?? newestBeat(await horizonTxs(k.keeper, 20));
    return b ? { name: k.name, ...b } : { name: k.name, error: "no heartbeat in its last 20 transactions" };
  } catch (e) {
    return { name: k.name, error: e instanceof Error ? e.message : String(e) };
  }
}

export function KeeperBadge() {
  const [beats, setBeats] = useState<(KeeperBeat | null)[]>(() => keepers.map(() => null));
  const [rescues, setRescues] = useState<Rescues>(null);
  const [now, setNow] = useState(() => Date.now());
  const chain = useMemo(
    () => makeChain({ rpcUrl: st.network.rpc, passphrase: Networks.TESTNET, explorer: EXPLORER, log: () => {}, print: () => {}, warn: () => {} }),
    [],
  );

  useEffect(() => {
    if (!keepers.length) return;
    let live = true;
    const loadBeats = async () => {
      const b = await Promise.all(keepers.map(readBeat));
      if (live) setBeats(b);
    };
    const byAddress = new Map(keepers.map((k) => [k.keeper, k.name]));
    const tallies = new Map<string, Tally>();
    const loadRescues = async () => {
      try {
        for (const g of guards) {
          let t = tallies.get(g.guard);
          if (!t) {
            const inst = await chain.server.getLedgerEntries(new Contract(g.guard).getFootprint());
            const deployed = inst.entries[0]?.lastModifiedLedgerSeq ?? 0;
            const oldest = (await chain.server.getHealth()).oldestLedger;
            t = { count: new Map(), fees: 0n, partial: deployed < oldest, nextLedger: Math.max(deployed, oldest) };
          }
          const r = await allRescues(chain, g.st, t.nextLedger);
          const count = new Map(t.count);
          let fees = t.fees;
          for (const l of r.lines) {
            const name = byAddress.get(l.keeper);
            if (!name) continue;
            count.set(name, (count.get(name) ?? 0) + 1);
            fees += l.fee;
          }
          tallies.set(g.guard, { ...t, count, fees, nextLedger: r.nextLedger });
        }
        const all = guards.map((g) => ({ g, t: tallies.get(g.guard)! }));
        if (live)
          setRescues({
            perKeeper: keepers.map((k) => ({ name: k.name, count: all.reduce((n, x) => n + (x.t.count.get(k.name) ?? 0), 0) })),
            fees: all.filter((x) => x.t.fees > 0n).map((x) => ({ code: x.g.code, amount: x.t.fees })),
            partial: all.some((x) => x.t.partial),
          });
      } catch {
        // The heartbeat line still shows; rescues are filled in on a later poll.
      }
    };
    void loadBeats();
    void loadRescues();
    const p1 = setInterval(() => void loadBeats(), POLL_MS);
    const p2 = setInterval(() => void loadRescues(), RESCUE_POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      live = false;
      clearInterval(p1);
      clearInterval(p2);
      clearInterval(tick);
    };
  }, [chain]);

  if (!keepers.length) return null;
  const { tone, text } = keepersLine(beats, now);
  const link = (k: (typeof keepers)[number]) => (
    <a href={`${EXPLORER}/account/${k.keeper}`} target="_blank" rel="noreferrer" title={`${k.name}: ${k.keeper}${k.host ? ` (${k.host})` : ""}`}>
      {k.name}
    </a>
  );
  // "8 rescues (Italy North 7, Malaysia West 1), 16.46 PUSD in fees": each keeper's name links to its account.
  let done: ReactNode = null;
  if (rescues) {
    const total = rescues.perKeeper.reduce((n, k) => n + k.count, 0);
    const fees = rescues.fees.length ? rescues.fees.map((f) => `${fmt7(f.amount)} ${f.code}`).join(" + ") : "0";
    done = (
      <>
        {total} rescue{total === 1 ? "" : "s"} (
        {keepers.map((k, i) => (
          <span key={k.keeper}>
            {i > 0 ? ", " : ""}
            {link(k)} {rescues.perKeeper[i]!.count}
          </span>
        ))}
        ), {fees} in fees{rescues.partial ? " (last 7 days)" : ""}
      </>
    );
  }
  return (
    <div className={`keeper-badge ${tone}`} data-testid="keeper-badge" data-tone={tone} title="The public keepers. Anyone can run a keeper.">
      <span className="dot" aria-hidden="true" />
      <span className="keeper-line" data-testid="keeper-line">{text}</span>
      {done && (
        <span className="keeper-rescues" data-testid="keeper-rescues">
          {done}
        </span>
      )}
    </div>
  );
}
