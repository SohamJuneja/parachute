import type { ReactNode } from "react";
import backtest from "virtual:backtest";
import research from "virtual:research";
import evidence from "../../docs/evidence.json";
import { type Card, type DemoState, EXPLORER, fmt, FULL_RUN, st } from "./demo/engine.ts";

const README_URL = "https://github.com/SohamJuneja/parachute/blob/main/research/README.md";
const BACKTEST_URL = "https://github.com/SohamJuneja/parachute/blob/main/research/backtest.md";
const REPO_URL = "https://github.com/SohamJuneja/parachute";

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
    <p className="recorded-tag" data-testid="recorded">
      Recorded run, {RECORDED.date}
    </p>
  );
}

const short = (a: string, n = 6) => `${a.slice(0, n)}...${a.slice(-n)}`;

// ---------- one loan's numbers, under its lane of the altimeter ----------

export function LaneReadout(props: {
  id: "protected" | "unprotected";
  title: string;
  card: Card | null;
  account: string | null;
  note: ReactNode;
  projection?: { k: number; xlmHeld: bigint; equity: bigint } | null;
  /** the recorded full run, shown before any live run */
  recorded?: { change: string; bad: boolean; links: { label: string; url: string }[] };
}) {
  const { card } = props;
  const rows: [string, string][] = [
    ["Health factor", card ? fmt.hf(card.hf) : "-"],
    ["XLM held", card ? fmt.num(card.xlmHeld) : "-"],
    ["Debt, PUSD", card ? fmt.num(card.debt) : "-"],
    ["Reserve, PUSD", card ? fmt.num(card.reserve) : "-"],
    ["Equity", card ? fmt.usd(card.equity) : "-"],
  ];
  return (
    <section className={`readout ${props.id}`} data-testid={`card-${props.id}`} aria-label={`${props.title} loan`}>
      <h3>{props.title}</h3>
      {props.recorded && <RecordedTag />}
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className="num">{v}</dd>
          </div>
        ))}
        {props.recorded && (
          <div className="change" data-testid={`recorded-${props.id}`}>
            <dt>Equity change</dt>
            <dd className={`num ${props.recorded.bad ? "bad" : ""}`}>
              {props.recorded.change}
              <span className="links">
                {props.recorded.links.map((l) => (
                  <a key={l.label} href={l.url} target="_blank" rel="noreferrer">
                    {l.label}
                  </a>
                ))}
              </span>
            </dd>
          </div>
        )}
      </dl>
      <p className="note">{props.note}</p>
      {props.projection && (
        <p className="note">
          Projected fill at k = {props.projection.k}: {fmt.num(props.projection.xlmHeld)} XLM left, equity {fmt.usd(props.projection.equity)}.
        </p>
      )}
      <p className="acct">
        {props.account ? (
          <a className="mono" href={`${EXPLORER}/contract/${props.account}`} target="_blank" rel="noreferrer">
            {short(props.account)}
          </a>
        ) : (
          <span className="muted">Account not opened yet</span>
        )}
      </p>
    </section>
  );
}

// ---------- you are the keeper ----------

export function KeeperNote({ s, txUrl }: { s: DemoState; txUrl: (h: string) => string }) {
  return (
    <section className="keeper-note" data-testid="keeper" aria-label="You are the keeper">
      <h3>You are the keeper</h3>
      <p className="muted small">Anyone can pull the cord. The guard opens it only when the chain says the loan is falling, and pays the fee from the loan's own reserve.</p>
      <dl>
        <div>
          <dt>Your keeper key</dt>
          <dd>
            {s.keeper ? (
              <a className="mono" href={`${EXPLORER}/account/${s.keeper}`} target="_blank" rel="noreferrer">
                {short(s.keeper)}
              </a>
            ) : (
              <span className="muted">made when the run starts</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Fee earned</dt>
          <dd className="num">{s.feeEarned > 0n ? `${fmt.num(s.feeEarned, 4)} PUSD` : "0 PUSD"}</dd>
        </div>
        <div>
          <dt>Rescue</dt>
          <dd>
            {s.rescueHash ? (
              <a className="mono" href={txUrl(s.rescueHash)} target="_blank" rel="noreferrer">
                {s.rescueHash.slice(0, 10)}...
              </a>
            ) : (
              <span className="muted">not yet</span>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

// ---------- what the run shows ----------

/** "-$2.20" as ["down", "$2.20"], so the sentence carries the sign once. */
const upDown = (usd: string): [string, string] => (usd.startsWith("-") ? ["down", usd.slice(1)] : ["up", usd.replace(/^\+/, "")]);

export function Result({ s }: { s: DemoState }) {
  const r = s.result;
  if (!r) {
    return (
      <section className="prose result" data-testid="result" aria-labelledby="result-h">
        <h2 id="result-h">What happened on testnet</h2>
        <p>
          In our last full run ({FULL_RUN.date}), XLM came back to $0.30. The protected loan was {upDown(FULL_RUN.protectedChange)[0]}{" "}
          <strong className="num">{upDown(FULL_RUN.protectedChange)[1]}</strong>, which is the rescue fee. The unprotected loan was {upDown(FULL_RUN.change)[0]}{" "}
          <strong className="num bad">{upDown(FULL_RUN.change)[1]}</strong>, lost when a liquidator filled its auction at k ={" "}
          {FULL_RUN.k}
          {FULL_RUN.current ? "" : " on an earlier deployment"} (
          <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer" data-testid="fill-link">
            fill tx
          </a>
          ).
        </p>
        <p className="muted">A live run on this page projects that fill with Blend's auction math instead of waiting about 15 minutes for a liquidator.</p>
      </section>
    );
  }
  const [first, full] = r.projections;
  return (
    <section className="prose result" data-testid="result" aria-labelledby="result-h">
      <h2 id="result-h">What your run shows</h2>
      <table className="result-table">
        <thead>
          <tr>
            <th scope="col">Loan</th>
            <th scope="col" className="n">
              Equity change
            </th>
            <th scope="col">How it is known</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Protected</th>
            <td className="n num">{fmt.usd(r.protectedChange)}</td>
            <td>Realised on testnet. The rescue fee is the only cost, and it still holds all 10,000 XLM.</td>
          </tr>
          {first && full ? (
            <>
              <tr>
                <th scope="row">Unprotected, filled at k = {first.k}</th>
                <td className="n num bad">{fmt.usd(first.change)}</td>
                <td rowSpan={2}>
                  Projected with Blend's auction math on this run's live auction. k = {first.k} is the first block a liquidator profits, k = 200 is the full discount. It
                  would sell {fmt.num(first.quote.lot[st.assets.xlm!.sac] ?? 0n, 0)} to {fmt.num(full.quote.lot[st.assets.xlm!.sac] ?? 0n, 0)} XLM at $0.225.
                </td>
              </tr>
              <tr>
                <th scope="row">Unprotected, filled at k = {full.k}</th>
                <td className="n num bad">{fmt.usd(full.change)}</td>
              </tr>
            </>
          ) : (
            <tr>
              <th scope="row">Unprotected</th>
              <td className="n">-</td>
              <td>No auction was open on this run, so there is nothing to project.</td>
            </tr>
          )}
        </tbody>
      </table>
      <p className="muted">
        Realised in our full run: {FULL_RUN.change} (k = {FULL_RUN.k}
        {FULL_RUN.current ? "" : ", on an earlier deployment"}),{" "}
        <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer" data-testid="fill-link">
          fill tx
        </a>
        .
      </p>
    </section>
  );
}

// ---------- why early matters: mainnet fills and the backtest, computed at build time ----------

const monthYear = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const dollars = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;

export function Why() {
  const { all, window: w } = research;
  const feb = backtest.feb2026;
  const times = Math.floor(feb.lossUsd / feb.fee25Usd);
  return (
    <section className="prose why" data-testid="why" aria-labelledby="why-h">
      <h2 id="why-h">Why early matters</h2>
      <p>
        <strong>Blend's auctions protect lenders. Parachute protects borrowers.</strong>
      </p>
      <p>
        Every lending market has to close a loan before its collateral stops covering its debt. On Blend, when a loan falls under HF 1.00, anyone can open an auction
        on it. The discount on your collateral grows every ledger until a liquidator takes it, so liquidators wait. In a crash they wait longer.
      </p>
      <div className="table-wrap">
        <table data-testid="why-table">
          <caption>Every user-liquidation fill on Blend's mainnet pools (v2 and v2.1), from Stellar's public Hubble data</caption>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col" className="n">
                Fills
              </th>
              <th scope="col" className="n">
                Auctions
              </th>
              <th scope="col" className="n">
                Median wait, ledgers (k)
              </th>
              <th scope="col" className="n">
                Filled at k 200 or later
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                {monthYear(all.first)} to {monthYear(all.last)}
              </th>
              <td className="n" data-testid="why-fills">
                {all.fills}
              </td>
              <td className="n">{all.auctions}</td>
              <td className="n" data-testid="why-median">
                {all.medianK}
              </td>
              <td className="n" data-testid="why-share">
                {all.shareAtOrPast200}%
              </td>
            </tr>
            <tr data-testid="why-window">
              <th scope="row">
                Feb 2026 window (YieldBlox exploit)
              </th>
              <td className="n">{w.fills}</td>
              <td className="n">{w.auctions}</td>
              <td className="n">{w.medianK}</td>
              <td className="n">{w.shareAtOrPast200}%</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        At k 200 the lot reaches its full size, so the borrower gives up the whole discount.
      </p>

      <h3>What a rescue would have cost instead</h3>
      <p>
        In the Feb 2026 window (the YieldBlox exploit) the discount cost borrowers {dollars(feb.lossUsd)}. A rescue of the same debt at the trigger would have charged {dollars(feb.fee25Usd)}{" "}
        in fees, about {times} times less.
      </p>
      <div className="table-wrap">
        <table data-testid="backtest-table">
          <caption>
            {backtest.all.fills} priced fills, {monthYear(backtest.first)} to {monthYear(backtest.last)}, USD, lower bounds
          </caption>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col" className="n">
                Fills
              </th>
              <th scope="col" className="n">
                Lost to the discount
              </th>
              <th scope="col" className="n">
                Rescue fee at the trigger, 25 bps
              </th>
              <th scope="col" className="n">
                At the 200 bps maximum
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Feb 2026 window (YieldBlox exploit)</th>
              <td className="n">{feb.fills}</td>
              <td className="n">{dollars(feb.lossUsd)}</td>
              <td className="n">{dollars(feb.fee25Usd)}</td>
              <td className="n">{dollars(feb.fee200Usd)}</td>
            </tr>
            <tr>
              <th scope="row">All priced fills</th>
              <td className="n">{backtest.all.fills}</td>
              <td className="n bad">{dollars(backtest.all.lossUsd)}</td>
              <td className="n">{dollars(backtest.all.fee25Usd)}</td>
              <td className="n">{dollars(backtest.all.fee200Usd)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="muted small">
        This is a what-if: none of these borrowers used Parachute. It assumes each had a reserve in a Parachute account and a keeper was live. Losses are concentrated:
        five fills carry {backtest.top5Share.toFixed(1)}% of the total. Method and caveats in{" "}
        <a href={BACKTEST_URL} target="_blank" rel="noreferrer">
          research/backtest.md
        </a>{" "}
        and{" "}
        <a href={README_URL} target="_blank" rel="noreferrer">
          research/README.md
        </a>
        . The February window overlaps the YieldBlox exploit.
      </p>
    </section>
  );
}

// ---------- how the cord works ----------

export function HowItWorks() {
  return (
    <section className="prose how" data-testid="how" aria-labelledby="how-h">
      <h2 id="how-h">How the cord works</h2>
      <figure className="cord">
        <ol aria-label="A rescue, in order">
          <li>
            <strong>Keeper</strong>
            <span>Anyone. Sends the rescue.</span>
          </li>
          <li>
            <strong>Guard</strong>
            <span>Reads your HF and the oracle on chain, then arms your delegate for this ledger.</span>
          </li>
          <li>
            <strong>Your account</strong>
            <span>Its rescue delegate approves one repay.</span>
          </li>
          <li>
            <strong>Blend pool</strong>
            <span>Debt repaid from your reserve. The guard checks HF went up.</span>
          </li>
        </ol>
        <figcaption>Then the guard pays the keeper's fee from your reserve. If any check fails, the whole transaction is undone.</figcaption>
      </figure>
      <h3>Rescue delegate</h3>
      <p>Your account names a delegate that can approve only two things: a repay of your own debt from your own reserve, and the keeper's fee, each once.</p>
      <h3>Guard</h3>
      <p>
        The guard measures your health factor from Blend and the oracle itself, and lets a rescue through only below your trigger, up to your target and cap, at a fee
        its curve allows.
      </p>
      <h3>Keeper</h3>
      <p>Anyone can be the keeper. They send the rescue and the guard pays them from your reserve: 0.25% at the trigger, rising to 2% near liquidation.</p>
    </section>
  );
}

// ---------- what is real here ----------

export function WhatIsReal() {
  return (
    <section className="prose real" aria-labelledby="real-h">
      <h2 id="real-h">What is real here</h2>
      <ul>
        <li>
          Real Blend v2.1 contracts on Stellar testnet, the same wasm as Blend's mainnet v2.1 deployment (pool{" "}
          <a className="mono" href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
            {st.contracts.pool!.slice(0, 6)}
          </a>
          ), plus the Parachute guard and rescue delegate.
        </li>
        <li>The price comes from a demo oracle that any visitor can move. That is how this page crashes XLM.</li>
        <li>PUSD is a testnet asset that stands in for USDC.</li>
        <li>
          The unprotected fill is projected in the browser with the same auction math the command line uses; a real fill needs about 15 minutes of ledgers.{" "}
          <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer">
            Our full run filled one for real.
          </a>
        </li>
        <li>
          The oracle is shared, so a run holds its lock (about 200 s, renewed each step) and only the lock holder can set prices. If another visitor is mid-run, this page
          waits and starts by itself.
        </li>
        <li>Keys are made in this tab and funded by friendbot. Nothing is stored.</li>
        {st.blendTestnetPool?.drill && (
          <li data-testid="blend-pool-line">
            Also works on Blend's own testnet pool.{" "}
            <a href={`${EXPLORER}/tx/${st.blendTestnetPool.drill.rescue}`} target="_blank" rel="noreferrer">
              rescue tx
            </a>
          </li>
        )}
      </ul>
      <p className="muted small">
        Testnet only, not audited.{" "}
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          Source on GitHub
        </a>
        .
      </p>
    </section>
  );
}
