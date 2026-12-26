import type { ReactNode } from "react";
import type { LogEntry } from "./demo/engine.ts";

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
