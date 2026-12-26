import { useEffect, useRef } from "react";

/**
 * The demo drawn as an altimeter: health factor is altitude. Each loan is a
 * jumper in its own lane. Below the deploy line (the guard's trigger) a keeper
 * may pull the protected loan's cord; its canopy opens and it climbs back to the
 * target. The ground is HF 1.00, where Blend can liquidate.
 *
 * Pure drawing: the page passes each lane's live health factor and state.
 */
export type LaneState = "ready" | "falling" | "canopy" | "ground";
export type Lane = { name: string; sub: string; hf: number | null; state: LaneState; note?: string };

const W = 560;
const H = 540;
const TOP = 1.6;
const BOTTOM = 0.92;
const Y0 = 72;
const Y1 = 500;
const y = (hf: number) => Y0 + ((TOP - Math.min(Math.max(hf, BOTTOM), TOP)) / (TOP - BOTTOM)) * (Y1 - Y0);
const LANE_X = [212, 440];

export function Altimeter(props: { lanes: [Lane, Lane]; trigger: number; target: number; groundNote?: string | null; label: string }) {
  const { lanes, trigger, target } = props;
  const ground = y(1);
  // Each lane remembers its last height, so a climb eases out and a fall speeds up.
  const last = useRef<(number | null)[]>([null, null]);
  const dirs = lanes.map((l, i) => {
    const prev = last.current[i];
    return prev != null && l.hf !== null && l.hf > prev ? "up" : "down";
  });
  const key = lanes.map((l) => l.hf).join("/");
  useEffect(() => {
    last.current = lanes.map((l) => l.hf);
  }, [key]);

  const ticks: number[] = [];
  for (let v = 1.0; v <= TOP + 1e-9; v += 0.05) ticks.push(Math.round(v * 100) / 100);

  return (
    <svg className="altimeter" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={props.label}>
      <defs>
        <pattern id="ground-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="10" className="hatch" />
        </pattern>
      </defs>

      {/* the tape */}
      <line x1={86} x2={86} y1={Y0 - 8} y2={ground} className="tape" />
      {ticks.map((v) => (
        <g key={v} className={`tick${Math.round(v * 100) % 10 === 0 ? " major" : ""}`}>
          <line x1={Math.round(v * 100) % 10 === 0 ? 72 : 78} x2={86} y1={y(v)} y2={y(v)} />
          <text x={64} y={y(v) + 5} textAnchor="end">
            {v.toFixed(2)}
          </text>
        </g>
      ))}
      <text x={86} y={Y0 - 22} textAnchor="middle" className="tape-title">
        HF
      </text>

      {/* lanes */}
      {lanes.map((l, i) => (
        <g key={l.name}>
          <line x1={LANE_X[i]} x2={LANE_X[i]} y1={Y0 - 4} y2={ground} className="lane-line" />
          <text x={LANE_X[i]} y={20} textAnchor="middle" className="lane-name">
            {l.name}
          </text>
          <text x={LANE_X[i]} y={38} textAnchor="middle" className="lane-sub">
            {l.sub}
          </text>
        </g>
      ))}

      {/* target and deploy lines */}
      <line x1={96} x2={W - 6} y1={y(target)} y2={y(target)} className="target-line" />
      <text x={W - 6} y={y(target) - 7} textAnchor="end" className="line-label">
        Target {target.toFixed(2)}
      </text>
      <line x1={96} x2={W - 6} y1={y(trigger)} y2={y(trigger)} className="deploy-line" />
      <text x={W - 6} y={y(trigger) - 7} textAnchor="end" className="line-label deploy">
        Deploy line {trigger.toFixed(2)}
      </text>

      {/* the ground */}
      <rect x={96} y={ground} width={W - 102} height={H - ground} className="ground-fill" />
      <rect x={96} y={ground} width={W - 102} height={H - ground} fill="url(#ground-hatch)" />
      <line x1={96} x2={W - 6} y1={ground} y2={ground} className="ground-line" />
      <text x={104} y={H - 14} className="ground-label">
        Ground, HF 1.00: liquidation
      </text>
      {props.groundNote && (
        <text x={LANE_X[1]} y={ground + 56} textAnchor="middle" className="ground-note">
          {props.groundNote}
        </text>
      )}

      {/* the jumpers */}
      {lanes.map((l, i) => {
        if (l.hf === null) return null;
        const onGround = l.state === "ground";
        const py = onGround ? ground - 11 : y(l.hf);
        // The two readings face each other between the lanes, so the right one never runs off the drawing.
        const side = i === 0 ? 1 : -1;
        return (
          <g
            key={l.name}
            className={`jumper state-${l.state} ${dirs[i]}`}
            style={{ transform: `translate(${LANE_X[i]}px, ${py}px)` }}
            data-testid={`jumper-${i === 0 ? "protected" : "unprotected"}`}
            data-state={l.state}
          >
            {l.state === "canopy" && <Canopy />}
            <circle r={11} className="body" />
            <circle r={4} cy={0} className="eye" />
            <text x={side * 20} y={6} textAnchor={side > 0 ? "start" : "end"} className="hf-reading">
              {l.hf > 1000 ? "no debt" : l.hf.toFixed(3)}
            </text>
            {l.note && (
              <text x={side * 20} y={26} textAnchor={side > 0 ? "start" : "end"} className={`jumper-note${onGround ? " bad" : ""}`}>
                {l.note}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** A ram-air canopy: seven cells, four line groups to the jumper. */
function Canopy() {
  const cells = 7;
  const left = -54;
  const width = 108;
  const top = -96;
  const base = -72;
  return (
    <g className="canopy">
      {[-50, -18, 18, 50].map((x) => (
        <line key={x} x1={x} y1={base + 2} x2={0} y2={-9} className="riser" />
      ))}
      <path d={canopyPath(left, width, top, base, cells)} className="cloth" />
      {Array.from({ length: cells - 1 }, (_, i) => {
        const x = left + ((i + 1) * width) / cells;
        return <line key={i} x1={x} x2={x} y1={base - 4} y2={top + 10 + Math.abs(x) / 6} className="rib" />;
      })}
    </g>
  );
}

/** Top edge as one smooth arc, bottom edge scalloped cell by cell, right to left. */
function canopyPath(left: number, width: number, top: number, base: number, cells: number): string {
  let p = `M ${left} ${base} C ${left + 4} ${top - 2}, ${left + width - 4} ${top - 2}, ${left + width} ${base}`;
  for (let i = cells; i > 0; i--) {
    const x1 = left + (i * width) / cells;
    const x0 = left + ((i - 1) * width) / cells;
    p += ` Q ${(x0 + x1) / 2} ${base - 8} ${x0} ${base}`;
  }
  return `${p} Z`;
}
