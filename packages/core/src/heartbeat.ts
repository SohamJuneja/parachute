// The public keeper's heartbeat: every 2 minutes it pays itself 1 stroop of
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
