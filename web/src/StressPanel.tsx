import { useEffect, useMemo, useRef, useState } from "react";
import { DEMO_MARKET, EST_RESCUE_NETWORK_FEE, fmtAmount, parseAmount, stateAt, type StressInput, type StressMarket, type StressResult, stressTest } from "@parachute/core";
import "./stress.css";

/** Longer rescue tables show their first and last rows until expanded. */
const HEAD_ROWS = 6;
const TAIL_ROWS = 3;

const price7 = (v: bigint): string => `$${fmtAmount(v, 7)}`;
/** $0.01 at 7 decimals. A liquidation line under it means XLM would have to lose nearly all its value. */
const LOW_PRICE = 100_000n;
/** A liquidation price, or "below $0.01" when it is too low to mean anything. */
const liqText = (v: bigint): string => (v < LOW_PRICE ? "below $0.01 (effectively never)" : price7(v));
const hf7 = (v: bigint | null): string => (v === null ? "no debt" : (Number(v) / 1e7).toFixed(7));
const amt = (v: bigint): string => fmtAmount(v, 7);
const text = (v: bigint, dp = 7) => fmtAmount(v, dp).replace(/,/g, "");

type Field = Exclude<keyof StressInput, "networkFeeXlm">;
const FIELDS: { key: Field; label: string; hint: string }[] = [
  { key: "collateralXlm", label: "Collateral (XLM)", hint: "XLM supplied to Blend." },
  { key: "debtPusd", label: "Debt (PUSD)", hint: "PUSD borrowed." },
  { key: "reservePusd", label: "Reserve (PUSD)", hint: "PUSD kept in the account. Rescues and fees are paid from it." },
  { key: "trigger", label: "Trigger", hint: "A rescue may fire below this health factor." },
  { key: "target", label: "Target", hint: "Each rescue repays enough to lift HF back to this." },
  { key: "cap", label: "Cap (PUSD)", hint: "The most one rescue may repay." },
];

/**
 * What a falling XLM price does to one loan, rescue by rescue, with the guard's and
 * Blend's integer math (packages/core/src/stress.ts). `initial` re-seeds a field
 * whenever its value changes, so /protect can feed it the loan and the settings form.
 */
export function StressPanel(props: { initial: StressInput; market?: StressMarket; currentPrice?: bigint; title?: string; marketNote?: string; compact?: boolean }) {
  const market = props.market ?? DEMO_MARKET;
  const [fields, setFields] = useState<Record<Field, string>>(() => seed(props.initial));
  // A change from outside (the loan, the settings form) replaces only the fields it changed.
  const seen = useRef(props.initial);
  const key = FIELDS.map((f) => String(props.initial[f.key])).join("/");
  useEffect(() => {
    const before = seen.current;
    seen.current = props.initial;
    const changed = FIELDS.filter((f) => before[f.key] !== props.initial[f.key]);
    if (changed.length) setFields((x) => ({ ...x, ...Object.fromEntries(changed.map((f) => [f.key, seed(props.initial)[f.key]])) }));
  }, [key]);
  const input = useMemo(() => parse(fields), [fields]);
  const problem = input ? check(input) : "Every field needs a number.";
  const net = props.initial.networkFeeXlm;
  const s = useMemo(() => (input && !problem ? stressTest({ ...input, networkFeeXlm: net }, market) : null), [input, problem, market, net]);

  return (
    <section className={`stress card${props.compact ? " compact" : ""}`} data-testid="stress">
      <header>
        <h2>{props.title ?? "Stress test"}</h2>
        <span className="sub">guard and Blend integer math, no estimates</span>
      </header>
      <div className="stress-fields">
        {FIELDS.map((f) => (
          <label className="stress-field" key={f.key}>
            <span>{f.label}</span>
            <input value={fields[f.key]} onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })} inputMode="decimal" data-testid={`stress-${f.key}`} />
            {!props.compact && <small>{f.hint}</small>}
          </label>
        ))}
      </div>
      {problem && <p className="warn-line">{problem}</p>}
      {s && <StressOutput s={s} input={input!} currentPrice={props.currentPrice} />}
      <p className="stress-note">
        Assumes XLM falls in 0.0000001 steps and a keeper rescues at the first price where HF is under the trigger, taking the fee our keeper names (90% of the curve's bound), and that no keeper sends a rescue whose fee is worth less than 1.5 times its network fee
        ({amt(props.initial.networkFeeXlm ?? EST_RESCUE_NETWORK_FEE)} XLM, what a rescue cost on testnet);
        PUSD stays at {price7(market.pusdPrice)}, interest rates stay as they are. {props.marketNote ?? ""} Pinned by unit tests and replayed on the guard and Blend contracts
        (contracts/guard/tests/rescue_auth.rs).
      </p>
    </section>
  );
}

function StressOutput({ s, input, currentPrice }: { s: StressResult; input: StressInput; currentPrice?: bigint }) {
  const sent = s.sent;
  const skipped = s.rescues.length - sent.length;
  const last = sent.at(-1);
  const [all, setAll] = useState(false);
  const long = s.rescues.length > HEAD_ROWS + TAIL_ROWS + 1;
  const rows = s.rescues.map((r, i) => ({ r, i })).filter(({ i }) => all || !long || i < HEAD_ROWS || i >= s.rescues.length - TAIL_ROWS);
  const top = maxBig(currentPrice ?? 0n, s.firstRescuePrice ?? 0n, s.liquidationPriceWithout ?? 0n);
  const hi = top + top / 5n || 10_000_000n;
  const lo = ((s.liquidationPrice ?? 0n) * 7n) / 10n;
  const [slider, setSlider] = useState<bigint>(currentPrice ?? s.firstRescuePrice ?? hi);
  const p = slider > hi ? hi : slider < lo ? lo : slider;
  const at = stateAt(s, p);
  const pct = (v: bigint) => (hi === lo ? 0 : (Number(v - lo) / Number(hi - lo)) * 100);
  const status = at.liquidatable ? "Blend can liquidate" : at.hf !== null && at.hf < input.trigger ? "below the trigger" : "above the trigger";

  return (
    <>
      <dl className="stress-out" data-testid="stress-out">
        <div>
          <dt>First rescue fires at</dt>
          <dd data-testid="stress-first">{s.firstRescuePrice === null ? "never (no debt)" : `XLM ${price7(s.firstRescuePrice)}`}</dd>
        </div>
        <div>
          <dt>Rescues keepers send</dt>
          <dd data-testid="stress-count">
            {sent.length}
            {last?.limitedBy === "reserve" && <span className="muted">the last one spends the reserve</span>}
            {skipped > 0 && <span className="muted">{skipped} no keeper will send</span>}
          </dd>
        </div>
        <div>
          <dt>After the last one</dt>
          <dd data-testid="stress-last">{last ? `at ${price7(last.price)}, HF ${hf7(last.hfAfter)}` : "no rescue"}</dd>
        </div>
        <div>
          <dt>Blend liquidates at</dt>
          <dd data-testid="stress-liq">
            {s.liquidationPrice === null ? "never" : liqText(s.liquidationPrice)}
            {s.liquidationPriceWithout !== null && <span className="muted"> ({liqText(s.liquidationPriceWithout)} without Parachute)</span>}
          </dd>
        </div>
      </dl>

      <div className="ladder">
        <svg viewBox="0 0 600 48" preserveAspectRatio="none" role="img" aria-label="XLM price levels">
          <rect className="zone liq" x={0} y={18} width={(pct(s.liquidationPrice ?? lo) * 6).toFixed(1)} height={18} />
          <rect className="zone rescue" x={(pct(s.liquidationPrice ?? lo) * 6).toFixed(1)} y={18} width={((pct(s.firstRescuePrice ?? lo) - pct(s.liquidationPrice ?? lo)) * 6).toFixed(1)} height={18} />
          <rect className="zone safe" x={(pct(s.firstRescuePrice ?? lo) * 6).toFixed(1)} y={18} width={((100 - pct(s.firstRescuePrice ?? lo)) * 6).toFixed(1)} height={18} />
          {s.liquidationPriceWithout !== null && <line className="mark without" x1={pct(s.liquidationPriceWithout) * 6} x2={pct(s.liquidationPriceWithout) * 6} y1={12} y2={42} />}
          {sent.map((r, i) => (
            <line key={i} className="mark rescue" x1={pct(r.price) * 6} x2={pct(r.price) * 6} y1={14} y2={40} />
          ))}
          {s.liquidationPrice !== null && <line className="mark liq" x1={pct(s.liquidationPrice) * 6} x2={pct(s.liquidationPrice) * 6} y1={12} y2={42} />}
          <polygon className="cursor" points={`${pct(p) * 6 - 6},4 ${pct(p) * 6 + 6},4 ${pct(p) * 6},14`} />
          <line className="cursor" x1={pct(p) * 6} x2={pct(p) * 6} y1={14} y2={44} />
        </svg>
        <p className="axis">
          <span>{lo < LOW_PRICE ? "$0" : price7(lo)}</span>
          <span>XLM price</span>
          <span>{price7(hi)}</span>
        </p>
        <input
          type="range"
          min={Number(lo)}
          max={Number(hi)}
          step={1}
          value={Number(p)}
          onChange={(e) => setSlider(BigInt(e.target.value))}
          aria-label="XLM price"
          data-testid="stress-slider"
        />
        <p className="legend">
          <span className="k safe" /> no rescue needed <span className="k rescue" /> rescues fire (ticks) <span className="k liq" /> Blend can liquidate{" "}
          <span className="k without" /> liquidation without Parachute
        </p>
        <p className="at" data-testid="stress-at">
          At XLM <strong>{price7(p)}</strong>: HF {hf7(at.hf)}, {status}. {at.rescuesDone} rescue{at.rescuesDone === 1 ? "" : "s"} done, debt {amt(at.debt)} PUSD, reserve{" "}
          {amt(at.reserve)} PUSD.
        </p>
      </div>

      <div className="stress-table-wrap">
        <table className="stress-table" data-testid="stress-table">
          <thead>
            <tr>
              <th>#</th>
              <th>XLM price</th>
              <th>HF before, after</th>
              <th>Repaid (PUSD)</th>
              <th>Fee to keeper</th>
              <th>Reserve left</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ r, i }) => (
              <tr key={i} className={r.worthIt ? "" : "dust"}>
                <td>{i + 1}</td>
                <td>{price7(r.price)}</td>
                <td>
                  {hf7(r.hfBefore)}, {hf7(r.hfAfter)}
                </td>
                <td>
                  {amt(r.amount)}
                  {r.limitedBy !== "need" && <span className="limit"> {r.limitedBy === "cap" ? "cap" : "reserve"}</span>}
                </td>
                <td title={`the curve's bound is ${amt(r.maxFee)} PUSD`}>
                  {amt(r.fee)} ({String(r.bps)} bps)
                  {!r.worthIt && <span className="limit"> no keeper will send this</span>}
                </td>
                <td>{amt(r.reserveAfter)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {long && (
        <button className="stress-more" onClick={() => setAll(!all)} data-testid="stress-all">
          {all ? "Show fewer" : `Show all ${s.rescues.length} rescues`}
        </button>
      )}
      {skipped > 0 && (
        <p className="stress-note">
          Grey rows: the fee is worth less than 1.5 times the rescue's network fee at that XLM price, so no keeper will send this and the loan stays as it was. The next row,
          if any, is the highest lower price where the fee rate pays.
        </p>
      )}
      <p className="stress-note">"cap" and "reserve" mark a rescue held below what the target asks for; the keeper then sends the most the guard accepts.</p>
    </>
  );
}

function seed(i: StressInput): Record<Field, string> {
  return {
    collateralXlm: text(i.collateralXlm),
    debtPusd: text(i.debtPusd),
    reservePusd: text(i.reservePusd),
    trigger: text(i.trigger, 4),
    target: text(i.target, 4),
    cap: text(i.cap),
  };
}

function parse(f: Record<Field, string>): StressInput | null {
  const out: Partial<StressInput> = {};
  for (const { key } of FIELDS) {
    const v = parseAmount(f[key]);
    if (v === null) return null;
    out[key] = v;
  }
  return out as StressInput;
}

function check(i: StressInput): string | null {
  if (i.collateralXlm <= 0n) return "Collateral must be more than 0 XLM.";
  if (i.trigger <= 10_000_100n) return "The guard needs a trigger above 1.0000100.";
  if (i.target <= i.trigger) return "Target must be above the trigger.";
  if (i.cap <= 0n) return "Cap must be more than 0 PUSD.";
  return null;
}

const maxBig = (...v: bigint[]): bigint => v.reduce((a, b) => (b > a ? b : a));
