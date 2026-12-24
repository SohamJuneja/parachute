import type { ReactNode } from "react";
import { type Card, type DemoState, EXPLORER, fmt, FULL_RUN, type LogEntry, STEPS, st } from "./demo/engine.ts";

const HF_MIN = 0.8;
const HF_MAX = 1.6;
const TRIGGER = 1.05;

export function hfClass(hf: number, trigger = TRIGGER): "red" | "amber" | "green" {
  if (hf < 1) return "red";
  if (hf < trigger) return "amber";
  return "green";
}

/** Semicircle gauge from HF 0.8 to 1.6 with marks at 1.00 (liquidation) and the trigger (1.05 in the demo). */
export function Gauge({ hf, trigger = TRIGGER }: { hf: number | null; trigger?: number }) {
  const r = 84;
  const cx = 100;
  const cy = 100;
  const toAngle = (v: number) => Math.PI * (1 - (Math.min(Math.max(v, HF_MIN), HF_MAX) - HF_MIN) / (HF_MAX - HF_MIN));
  const point = (v: number, rad = r) => [cx + rad * Math.cos(toAngle(v)), cy - rad * Math.sin(toAngle(v))] as const;
  const arc = (from: number, to: number) => {
    const [x1, y1] = point(from);
    const [x2, y2] = point(to);
    return `M ${x1} ${y1} A ${r} ${r} 0 0 1 ${x2} ${y2}`;
  };
  const noDebt = hf !== null && hf > 1000;
  const cls = hf === null || noDebt ? "idle" : hfClass(hf, trigger);
  const tick = (v: number, label: string, inside = false) => {
    const [x1, y1] = point(v, r - 13);
    const [x2, y2] = point(v, r + 7);
    const [tx, ty] = point(v, inside ? r - 24 : r + 19);
    return (
      <g className="tick" key={label}>
        <line x1={x1} y1={y1} x2={x2} y2={y2} />
        <text x={tx} y={ty} textAnchor="middle">
          {label}
        </text>
      </g>
    );
  };
  return (
    <svg className={`gauge ${cls}`} viewBox="0 -8 200 122" role="img" aria-label={`health factor ${hf === null ? "unknown" : hf.toFixed(3)}`}>
      <path className="track" d={arc(HF_MIN, HF_MAX)} />
      {hf !== null && !noDebt && <path className="fill" d={arc(HF_MIN, hf)} />}
      {tick(1, "1.00", true)}
      {tick(trigger, trigger.toFixed(2))}
      <text className="value" x={cx} y={cy - 12} textAnchor="middle">
        {hf === null ? "-" : noDebt ? "no debt" : hf.toFixed(3)}
      </text>
      <text className="caption" x={cx} y={cy + 8} textAnchor="middle">
        health factor
      </text>
    </svg>
  );
}

const hfNum = (v: bigint) => Number(v) / 1e7;

export function AccountCard(props: {
  title: string;
  subtitle: string;
  card: Card | null;
  account: string | null;
  note: ReactNode;
  projection?: { k: number; xlmHeld: bigint; equity: bigint } | null;
  /** the recorded full run, shown before any live run */
  recorded?: { tag: ReactNode; change: string; bad: boolean; links: { label: string; url: string }[] };
}) {
  const { card } = props;
  const hf = card ? hfNum(card.hf) : null;
  // A recorded loss (the liquidated twin, healthy again after its fill) reads as red, whatever its HF now.
  const tone = props.recorded?.bad ? "red" : hf === null || hf > 1000 ? "" : hfClass(hf);
  return (
    <section className={`card ${tone}`} data-testid={`card-${props.title.toLowerCase()}`}>
      <header>
        <h2>{props.title}</h2>
        <span className="sub">{props.subtitle}</span>
      </header>
      {props.recorded && props.recorded.tag}
      <Gauge hf={hf} />
      <dl className="stats">
        <div>
          <dt>XLM held</dt>
          <dd>{card ? fmt.num(card.xlmHeld) : "-"}</dd>
        </div>
        <div>
          <dt>Debt (PUSD)</dt>
          <dd>{card ? fmt.num(card.debt) : "-"}</dd>
        </div>
        <div>
          <dt>Reserve (PUSD)</dt>
          <dd>{card ? fmt.num(card.reserve) : "-"}</dd>
        </div>
        <div>
          <dt>Equity</dt>
          <dd>{card ? fmt.usd(card.equity) : "-"}</dd>
        </div>
      </dl>
      <p className="note">{props.note}</p>
      {props.recorded && (
        <p className="recorded-line" data-testid={`recorded-${props.title.toLowerCase()}`}>
          Equity change <strong className={props.recorded.bad ? "red" : "green"}>{props.recorded.change}</strong>
          {props.recorded.links.map((l) => (
            <a key={l.label} href={l.url} target="_blank" rel="noreferrer">
              {l.label}
            </a>
          ))}
        </p>
      )}
      {props.projection && (
        <p className="projected">
          <span className="tag">projection</span> filled at k = {props.projection.k}: {fmt.num(props.projection.xlmHeld)} XLM, equity {fmt.usd(props.projection.equity)}
        </p>
      )}
      <p className="acct">
        {props.account ? (
          <a href={`${EXPLORER}/contract/${props.account}`} target="_blank" rel="noreferrer">
            {props.account.slice(0, 6)}...{props.account.slice(-6)}
          </a>
        ) : (
          "account not opened yet"
        )}
      </p>
    </section>
  );
}

export function PriceStrip({ s }: { s: DemoState }) {
  const current = s.active ?? (s.done > 0 ? s.done - 1 : null);
  return (
    <ol className="strip" aria-label="XLM price path">
      {STEPS.map((step, i) => {
        const state = i === s.active ? "active" : i < s.done ? "done" : "todo";
        return (
          <li key={step.id} className={`${state} ${i === current ? "current" : ""}`}>
            <span className="price">{fmt.price(step.price)}</span>
            <span className="label">{step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function KeeperPanel({ s, txUrl }: { s: DemoState; txUrl: (h: string) => string }) {
  return (
    <aside className="keeper" data-testid="keeper">
      <h2>You are the keeper</h2>
      <p className="muted">Anyone can pull the cord. The guard only lets it open when the chain says the loan is falling, and pays the fee from the loan's own reserve.</p>
      <dl>
        <dt>Keeper address</dt>
        <dd className="mono">
          {s.keeper ? (
            <a href={`${EXPLORER}/account/${s.keeper}`} target="_blank" rel="noreferrer">
              {s.keeper.slice(0, 6)}...{s.keeper.slice(-6)}
            </a>
          ) : (
            "generated when the run starts"
          )}
        </dd>
        <dt>Fee earned this run</dt>
        <dd className="mono big">{s.feeEarned > 0n ? `${fmt.num(s.feeEarned, 4)} PUSD` : "0 PUSD"}</dd>
        <dt>Rescue transaction</dt>
        <dd className="mono">
          {s.rescueHash ? (
            <a href={txUrl(s.rescueHash)} target="_blank" rel="noreferrer">
              {s.rescueHash.slice(0, 10)}...
            </a>
          ) : (
            "not yet"
          )}
        </dd>
      </dl>
    </aside>
  );
}

export function ResultBanner({ s }: { s: DemoState }) {
  const r = s.result;
  if (!r) {
    return (
      <section className="result pending" data-testid="result">
        <p>
          Recorded run, {FULL_RUN.date}: back at $0.30 the protected loan is down <strong>{FULL_RUN.protectedChange}</strong> (the rescue fee) and the unprotected one{" "}
          <strong className="red">{FULL_RUN.change}</strong>, realised when a liquidator filled its auction at k = {FULL_RUN.k}
          {FULL_RUN.current ? "" : " on an earlier deployment"}.{" "}
          <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer" data-testid="fill-link">
            fill tx
          </a>
          . A live run projects the unprotected fill instead of waiting about 15 minutes for one.
        </p>
      </section>
    );
  }
  const [first, full] = r.projections;
  return (
    <section className="result" data-testid="result">
      <div className="side">
        <h3>Protected</h3>
        <p className="figure">{fmt.usd(r.protectedChange)}</p>
        <p className="muted">Equity change from the start, realised live on testnet: the rescue fee is the only cost. It still holds all 10,000 XLM.</p>
      </div>
      <div className="side">
        <h3>
          Unprotected <span className="tag">projection</span>
        </h3>
        {first && full ? (
          <>
            <p className="figure red">
              {fmt.usd(first.change)} <span className="at">at k = {first.k}</span>
            </p>
            <p className="figure red small">
              {fmt.usd(full.change)} <span className="at">at k = {full.k}</span>
            </p>
            <p className="muted">
              Projected with Blend's auction math on this run's live auction: k = {first.k} is the first block a liquidator profits, k = 200 is the full discount. It
              would have sold {fmt.num(first.quote.lot[st.assets.xlm!.sac] ?? 0n, 0)} to {fmt.num(full.quote.lot[st.assets.xlm!.sac] ?? 0n, 0)} XLM at $0.225.
            </p>
          </>
        ) : (
          <p className="muted">No auction was open on this run, so there is nothing to project.</p>
        )}
        <p className="realised">
          Realised in our full run: {FULL_RUN.change} (k = {FULL_RUN.k}
          {FULL_RUN.current ? "" : ", on an earlier deployment"}){" "}
          <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer" data-testid="fill-link">
            fill tx
          </a>
        </p>
      </div>
    </section>
  );
}

export function EventLog(props: {
  log: LogEntry[];
  startedAt: number | null;
  txUrl: (h: string) => string;
  /** the recorded full run, shown before any live run, the same way the cards show it */
  recorded?: { tag: ReactNode; entries: { text: string; hash?: string; url?: string }[] };
}) {
  const { log, startedAt, txUrl, recorded } = props;
  return (
    <section className="log" data-testid="log">
      <h2>Event log</h2>
      {recorded ? (
        <>
          {recorded.tag}
          <ol data-testid="recorded-log">
            {recorded.entries.map((e) => (
              <li key={e.text} className="tx">
                <span className="t" />
                <span className="text">{e.text}</span>
                {e.hash && e.url ? (
                  <a className="txlink" href={e.url} target="_blank" rel="noreferrer">
                    tx {e.hash.slice(0, 8)}
                  </a>
                ) : (
                  <span />
                )}
              </li>
            ))}
          </ol>
          <p className="muted log-foot">A live run lists every transaction here with a link to stellar.expert.</p>
        </>
      ) : log.length === 0 ? (
        <p className="muted">Every transaction appears here with a link to stellar.expert.</p>
      ) : (
        <ol>
          {log.map((e) => (
            <li key={e.id} className={e.kind}>
              <span className="t">{startedAt ? `+${((e.at - startedAt) / 1000).toFixed(1)}s` : ""}</span>
              <span className="text">{e.text}</span>
              {e.hash && (
                <a className="txlink" href={txUrl(e.hash)} target="_blank" rel="noreferrer">
                  tx {e.hash.slice(0, 8)}
                </a>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function Footnote() {
  return (
    <section className="footnote">
      <h2>What is real here</h2>
      <ul>
        <li>
          Real Blend v2.0.0 contracts on Stellar testnet (pool{" "}
          <a href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
            {st.contracts.pool!.slice(0, 6)}
          </a>
          ), plus the Parachute guard and rescue delegate.
        </li>
        <li>The price comes from a demo oracle that any visitor can move. That is how this page crashes XLM.</li>
        <li>PUSD is a testnet asset that stands in for USDC.</li>
        <li>
          The unprotected fill is projected in the browser with the same auction mirror the CLI uses; a real fill needs about 15 minutes of ledgers.{" "}
          <a href={FULL_RUN.fillUrl} target="_blank" rel="noreferrer">
            Our full run filled one for real.
          </a>
        </li>
        <li>
          The oracle is shared, so a run holds its lock (about 200 s, renewed each step) and only the lock holder can set prices. If another visitor is mid-run, this page waits and starts by itself.
        </li>
        <li>Keys are generated in this tab and funded by friendbot. Nothing is stored.</li>
        {st.blendTestnetPool?.drill && (
          <li data-testid="blend-pool-line">
            Also works on Blend's own testnet pool.{" "}
            <a href={`${EXPLORER}/tx/${st.blendTestnetPool.drill.rescue}`} target="_blank" rel="noreferrer">
              rescue tx
            </a>
          </li>
        )}
      </ul>
    </section>
  );
}
