// "Public keeper: online, last check 12s ago, watching 34 loans", read from the
// public keeper Worker's GET /status (keeper-worker/src/index.ts). Red when the
// last check is older than 3 minutes or the Worker is unreachable.
//
// The URL is deployments/public-keeper.json's statusUrl, or VITE_KEEPER_STATUS_URL
// at build time (e.g. http://127.0.0.1:8787/status against wrangler dev).
// Without either the badge is not shown.

import { useEffect, useState } from "react";
import keeperConfig from "../../deployments/public-keeper.json";
import "./keeper-badge.css";

const STALE_S = 180;
const POLL_MS = 30_000;

const statusUrl: string | null = (import.meta.env.VITE_KEEPER_STATUS_URL as string | undefined) || (keeperConfig.statusUrl as string | null);

type KeeperStatus = { lastRun: string | null; ageS: number | null; watched: number; rescuesDone: number; lastRunOk: boolean };
type Seen = { status: KeeperStatus; fetchedAt: number } | { error: string; fetchedAt: number } | null;

function ago(s: number): string {
  if (s < 120) return `${Math.max(0, Math.round(s))}s ago`;
  if (s < 7_200) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3_600)}h ago`;
}

export function KeeperBadge() {
  const [seen, setSeen] = useState<Seen>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!statusUrl) return;
    let live = true;
    const load = async () => {
      try {
        const r = await fetch(statusUrl, { cache: "no-store" });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const status = (await r.json()) as KeeperStatus;
        if (live) setSeen({ status, fetchedAt: Date.now() });
      } catch (e) {
        if (live) setSeen({ error: e instanceof Error ? e.message : String(e), fetchedAt: Date.now() });
      }
    };
    void load();
    const poll = setInterval(() => void load(), POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      live = false;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, []);

  if (!statusUrl) return null;
  let tone = "wait";
  let text = "Public keeper: checking...";
  if (seen && "error" in seen) {
    tone = "bad";
    text = "Public keeper: unreachable";
  } else if (seen) {
    const st = seen.status;
    if (st.ageS === null || st.ageS === undefined) {
      tone = "bad";
      text = "Public keeper: no check yet";
    } else {
      // The Worker's own clock gives the age at fetch time; count on from there.
      const age = st.ageS + (now - seen.fetchedAt) / 1000;
      const stale = age > STALE_S;
      tone = stale ? "bad" : "ok";
      text = `Public keeper: ${stale ? "stale" : "online"}, last check ${ago(age)}, watching ${st.watched} loan${st.watched === 1 ? "" : "s"}`;
    }
  }
  return (
    <a className={`keeper-badge ${tone}`} href={statusUrl} target="_blank" rel="noreferrer" data-testid="keeper-badge" data-tone={tone} title="This keeper's live status (JSON). Anyone can run a keeper.">
      <span className="dot" aria-hidden="true" />
      {text}
    </a>
  );
}
