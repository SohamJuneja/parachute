import research from "virtual:research";
import evidence from "../../docs/evidence.json";
import { type Card, EXPLORER } from "./demo/engine.ts";

const README_URL = "https://github.com/SohamJuneja/parachute/blob/main/research/README.md";

// ---------- the recorded run (docs/evidence.json, written by `npm run demo:full`) ----------

const parse7 = (s: string): bigint => {
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  const v = BigInt(i!) * 10_000_000n + BigInt(f.padEnd(7, "0").slice(0, 7) || "0");
  return neg ? -v : v;
};
const card = (c: (typeof evidence.cards)["protected"]): Card => ({
  hf: parse7(c.hf),
  xlmHeld: parse7(c.xlmHeld),
  debt: parse7(c.debtPusd),
  reserve: parse7(c.reservePusd),
  equity: parse7(c.equityUsd),
  auctionOpen: false,
});

export const RECORDED = {
  date: evidence.date.slice(0, 10),
  protected: card(evidence.cards.protected),
  unprotected: card(evidence.cards.twin),
  protectedChange: evidence.protectedChange.usd,
  twinChange: evidence.twinChange.usd,
  k: evidence.k,
  rescueFee: evidence.rescueFeePusd,
  accounts: { protected: evidence.accounts.protected, unprotected: evidence.accounts.twin },
  txs: { rescue: evidence.txs.rescue.url, auction: evidence.txs.auction.url, fill: evidence.txs.fill.url },
  hashes: { rescue: evidence.txs.rescue.hash, auction: evidence.txs.auction.hash, fill: evidence.txs.fill.hash },
};

/** The recorded run's transactions, for the event log before any live run. */
export const RECORDED_LOG: { text: string; hash?: string; url?: string }[] = [
  {
    text: `A keeper rescued the protected loan at the trigger, repaying from its reserve for a ${evidence.rescueFeePusd.replace(/0+$/, "")} PUSD fee.`,
    hash: RECORDED.hashes.rescue,
    url: RECORDED.txs.rescue,
  },
  { text: "The unprotected loan fell under HF 1.00 and a liquidation auction opened on it.", hash: RECORDED.hashes.auction, url: RECORDED.txs.auction },
  {
    text: `A liquidator filled the auction at k = ${evidence.k}, leaving the loan ${Number(evidence.cards.twin.xlmHeld).toLocaleString("en-US", { maximumFractionDigits: 0 })} of its 10,000 XLM.`,
    hash: RECORDED.hashes.fill,
    url: RECORDED.txs.fill,
  },
  { text: `Back at $${Number(evidence.xlmPriceEnd).toFixed(2)}: protected ${evidence.protectedChange.usd}, unprotected ${evidence.twinChange.usd}.` },
];

export function RecordedTag() {
  return (
    <span className="recorded-tag" data-testid="recorded">
      Recorded run, {RECORDED.date}
    </span>
  );
}

// ---------- why this matters: Blend mainnet fills, computed from the CSV at build time ----------

const monthYear = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const dayMonth = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export function WhyStrip() {
  const { all, window: w } = research;
  return (
    <section className="why" data-testid="why">
      <h2>Why this matters</h2>
      <div className="why-grid">
        <div>
          <p className="big" data-testid="why-fills">{all.fills}</p>
          <p>
            Blend mainnet liquidation fills, {monthYear(all.first)} to {monthYear(all.last)} ({all.auctions} auctions)
          </p>
        </div>
        <div>
          <p className="big" data-testid="why-median">k = {all.medianK}</p>
          <p>median fill, in ledgers after the auction starts: liquidators wait for the discount</p>
        </div>
        <div>
          <p className="big" data-testid="why-share">{all.shareAtOrPast200}%</p>
          <p>filled at k = 200 or later, when the borrower gives up the full discount</p>
        </div>
        <div className="window">
          <p className="big" data-testid="why-window">
            {w.fills} fills, k = {w.medianK}, {w.shareAtOrPast200}%
          </p>
          <p>
            {dayMonth(w.first)} to {dayMonth(w.last)}, {w.last.slice(0, 4)} (the YieldBlox incident): fills, median k, share at k = 200 or later
          </p>
        </div>
      </div>
      <p className="why-foot">
        Method: every user-liquidation fill (auction type 0) on Blend v2 and v2.1 mainnet pools in Hubble's contract events, decoded with Blend's event layout; k is the fill
        ledger minus the auction's start block. Caveats: no USD totals (no oracle price history was rebuilt), partial fills count one by one, and the Feb 2026 window may be
        exploit-related.{" "}
        <a href={README_URL} target="_blank" rel="noreferrer">
          research/README.md
        </a>
      </p>
    </section>
  );
}

// ---------- how it works ----------

export function HowItWorks() {
  return (
    <section className="how" data-testid="how">
      <h2>How it works</h2>
      <svg className="how-diagram tall" viewBox="0 0 300 300" role="img" aria-label="keeper calls the guard, the guard arms the rescue delegate, the account repays Blend from its reserve">
        <defs>
          <marker id="arrow-tall" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="head" />
          </marker>
        </defs>
        {[
          { y: 4, label: "Keeper", sub: "anyone" },
          { y: 78, label: "Guard", sub: "checks HF on chain" },
          { y: 152, label: "Your account", sub: "rescue delegate approves" },
          { y: 226, label: "Blend pool", sub: "debt repaid" },
        ].map((b) => (
          <g key={b.label}>
            <rect x={60} y={b.y} width={180} height={52} rx={8} className="box" />
            <text x={150} y={b.y + 23} textAnchor="middle" className="label">
              {b.label}
            </text>
            <text x={150} y={b.y + 41} textAnchor="middle" className="sub">
              {b.sub}
            </text>
          </g>
        ))}
        <line x1={150} y1={56} x2={150} y2={76} className="edge" markerEnd="url(#arrow-tall)" />
        <line x1={150} y1={130} x2={150} y2={150} className="edge" markerEnd="url(#arrow-tall)" />
        <line x1={150} y1={204} x2={150} y2={224} className="edge" markerEnd="url(#arrow-tall)" />
        <path d="M 240 178 C 290 178, 290 30, 242 30" className="edge fee" markerEnd="url(#arrow-tall)" />
        <text x={150} y={296} textAnchor="middle" className="sub">
          dashed: the fee goes from your reserve to the keeper
        </text>
      </svg>
      <svg className="how-diagram wide" viewBox="0 0 720 112" role="img" aria-label="keeper calls the guard, the guard arms the rescue delegate, the account repays Blend from its reserve">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="head" />
          </marker>
        </defs>
        {[
          { x: 6, label: "Keeper", sub: "anyone" },
          { x: 186, label: "Guard", sub: "checks HF on chain" },
          { x: 366, label: "Your account", sub: "rescue delegate approves" },
          { x: 546, label: "Blend pool", sub: "debt repaid" },
        ].map((b) => (
          <g key={b.label}>
            <rect x={b.x} y={18} width={168} height={52} rx={8} className="box" />
            <text x={b.x + 84} y={41} textAnchor="middle" className="label">
              {b.label}
            </text>
            <text x={b.x + 84} y={59} textAnchor="middle" className="sub">
              {b.sub}
            </text>
          </g>
        ))}
        <line x1={174} y1={44} x2={184} y2={44} className="edge" markerEnd="url(#arrow)" />
        <line x1={354} y1={44} x2={364} y2={44} className="edge" markerEnd="url(#arrow)" />
        <line x1={534} y1={44} x2={544} y2={44} className="edge" markerEnd="url(#arrow)" />
        <path d="M 450 70 C 450 90, 90 90, 90 72" className="edge fee" markerEnd="url(#arrow)" />
        <text x={270} y={106} textAnchor="middle" className="sub">
          the fee goes from your reserve to the keeper
        </text>
      </svg>
      <div className="how-grid">
        <div className="how-box">
          <h3>Rescue delegate</h3>
          <p>Your account names a delegate that can approve only two things: a repay of your own debt from your own reserve, and the keeper's fee, each once.</p>
        </div>
        <div className="how-box">
          <h3>Guard</h3>
          <p>The guard measures your health factor from Blend and the oracle itself, and lets a rescue through only below your trigger, up to your target and cap, at a fee its curve allows.</p>
        </div>
        <div className="how-box">
          <h3>Keeper</h3>
          <p>Anyone can be the keeper: they send the rescue transaction and the guard pays them the fee from your reserve, 0.25% at the trigger rising to 2% near liquidation.</p>
        </div>
      </div>
    </section>
  );
}

export const explorerContract = (id: string) => `${EXPLORER}/contract/${id}`;
