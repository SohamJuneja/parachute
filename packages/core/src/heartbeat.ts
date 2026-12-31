// The public keepers' heartbeat: every 2 minutes each one pays itself 1 stroop of
// XLM with a text memo "parachute: watching N". A text memo holds at most 28
// bytes (https://developers.stellar.org/docs/learn/fundamentals/transactions/operations-and-transactions#memo).
// The status badge (web/src/KeeperBadge.tsx) reads the keeper's latest
// transaction from Horizon and parses N back. Browser-safe.

export const HEARTBEAT_PREFIX = "parachute: watching ";
export const MEMO_TEXT_MAX_BYTES = 28;
/** Seconds between heartbeats. */
export const HEARTBEAT_EVERY_S = 120;
/** The badge turns red when the newest keeper transaction is older than this. */
export const HEARTBEAT_STALE_S = 360;

export function heartbeatMemo(watching: number): string {
  if (!Number.isInteger(watching) || watching < 0) throw new Error(`bad watching count ${watching}`);
  const m = `${HEARTBEAT_PREFIX}${watching}`;
  if (new TextEncoder().encode(m).length > MEMO_TEXT_MAX_BYTES) throw new Error(`memo "${m}" is over ${MEMO_TEXT_MAX_BYTES} bytes`);
  return m;
}

/** N from "parachute: watching N", or undefined for any other memo. */
export function parseHeartbeat(memo: string | undefined | null): number | undefined {
  if (!memo?.startsWith(HEARTBEAT_PREFIX)) return undefined;
  const rest = memo.slice(HEARTBEAT_PREFIX.length);
  return /^\d+$/.test(rest) ? Number(rest) : undefined;
}

// ---------- the public keepers ----------

/** One public keeper from deployments/public-keeper.json. */
export type PublicKeeper = { name: string; keeper: string; host?: string };

/**
 * The keepers in deployments/public-keeper.json: `{ "keepers": [{ name, keeper, host }] }`.
 * The older one-keeper shape `{ "keeper": "G..." }` reads as one keeper named "public keeper".
 */
export function publicKeepers(cfg: unknown): PublicKeeper[] {
  const c = (cfg ?? {}) as { keepers?: PublicKeeper[]; keeper?: string; host?: string };
  const list = Array.isArray(c.keepers) ? c.keepers : c.keeper ? [{ name: "public keeper", keeper: c.keeper, host: c.host }] : [];
  for (const k of list) if (!/^G[A-Z2-7]{55}$/.test(k.keeper ?? "") || !k.name) throw new Error(`bad public keeper entry ${JSON.stringify(k)}`);
  if (new Set(list.map((k) => k.keeper)).size !== list.length) throw new Error("a public keeper is listed twice");
  return list;
}

/** "public keeper Italy North" for a listed keeper, undefined for anyone else. */
export function keeperLabel(list: PublicKeeper[], address: string): string | undefined {
  const k = list.find((x) => x.keeper === address);
  return k ? `public keeper ${k.name}` : undefined;
}

/** A keeper's newest heartbeat (ms since epoch, N), or why it could not be read. */
export type KeeperBeat = { name: string; at?: number; watching?: number; error?: string };

function ago(s: number): string {
  if (s < 60) return `${Math.max(0, Math.round(s))}s ago`;
  if (s < 7_200) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3_600)}h ago`;
}

/**
 * The badge's line for all public keepers: "2 keepers watching 3 loans (mostly demo and test loans), heartbeats 34s and 1m ago".
 * A keeper is online when its newest heartbeat is at most HEARTBEAT_STALE_S old. Tone: "ok" when
 * all are online, "warn" when some are, "bad" when none is, "wait" before the first read.
 * The loan count is the largest any online keeper reports (each watches every registered loan).
 */
export function keepersLine(beats: (KeeperBeat | null)[], nowMs: number): { tone: "ok" | "warn" | "bad" | "wait"; text: string } {
  if (beats.length === 0) return { tone: "bad", text: "No public keeper configured" };
  if (beats.some((b) => b === null)) return { tone: "wait", text: "Public keepers: checking..." };
  const all = beats as KeeperBeat[];
  const age = (b: KeeperBeat) => (b.at === undefined ? Infinity : (nowMs - b.at) / 1000);
  const online = all.filter((b) => !b.error && age(b) <= HEARTBEAT_STALE_S);
  const offline = all.filter((b) => !online.includes(b));
  const loans = (n: number) => `${n} loan${n === 1 ? "" : "s"}`;
  const keepers = (n: number) => `${n} keeper${n === 1 ? "" : "s"}`;
  if (online.length === 0) {
    const why = all.map((b) => `${b.name} ${b.error ?? (b.at === undefined ? "no heartbeat" : `last heartbeat ${ago(age(b))}`)}`).join("; ");
    return { tone: "bad", text: `Public keepers: offline (${why})` };
  }
  const watching = Math.max(...online.map((b) => b.watching ?? 0));
  const beatsText = online.length === 1 ? `heartbeat ${ago(age(online[0]!))}` : `heartbeats ${online.map((b) => ago(age(b)).replace(/ ago$/, "")).join(" and ")} ago`;
  const head = offline.length === 0 ? `${keepers(online.length)} watching` : `${online.length} of ${keepers(all.length)} watching`;
  const down = offline.length ? ` (${offline.map((b) => b.name).join(", ")} offline)` : "";
  // Testnet: nearly every protected loan is one a demo, a drill or an e2e run opened, and the count says so.
  const whose = watching > 1 ? " (mostly demo and test loans)" : watching === 1 ? " (on testnet)" : "";
  return { tone: offline.length ? "warn" : "ok", text: `${head} ${loans(watching)}${whose}, ${beatsText}${down}` };
}
