// The oracle check on /protect's dashboard (core oracle-check.ts): one calm line
// while the pool's prices agree with the providers' median, a boxed warning when
// one is more than 5% off. On a pool with a test oracle (the demo pool) being off
// is expected and no risk, so it reads as a plain note, not as a warning.
// Either way the prices and their ages are one click away.

import { type AssetCheck, assetLine, checkTone, fmtAge, fmtDeviation, fmtUsd, type OracleCheck } from "@parachute/core";
import { EXPLORER } from "./session.ts";

const signed = (pct: number) => `${pct < 0 ? "-" : "+"}${fmtDeviation(pct)}`;

export function OracleCheckLine({ check }: { check: OracleCheck | "failed" | null }) {
  if (check === null || check === "failed") {
    return (
      <p className="muted oracle" data-testid="oracle-check" data-verdict={check ?? "reading"}>
        {check === null ? "Oracle check: comparing the pool's prices with Reflector, RedStone and Chainlink..." : "Oracle check: the prices could not be read just now. The page tries again."}
      </p>
    );
  }
  const { worst } = check;
  const tone = checkTone(check);
  return (
    <div className={`oracle ${tone === "warning" ? "off" : ""}`} data-testid="oracle-check" data-verdict={tone}>
      {tone === "expected" && worst ? (
        <p>
          Oracle check: this pool's oracle is {fmtDeviation(worst.deviationPct!)} off the market, as expected here. {assetLine(worst)} {check.expected}
        </p>
      ) : tone === "warning" && worst ? (
        <>
          <p className="head">Warning: your pool's oracle disagrees with the market by {fmtDeviation(worst.deviationPct!)}.</p>
          <p>{assetLine(worst)}</p>
          <p>Rescues and Blend's liquidations both follow the pool's oracle, so your protection works as before.</p>
        </>
      ) : tone === "agree" ? (
        <p>Oracle check: the pool's prices agree with the market. {assetLine(check.assets[0]!)}</p>
      ) : (
        <p>Oracle check: not every price could be compared. {check.assets.filter((a) => a.disagrees === null).map(assetLine).join(" ")}</p>
      )}
      <details>
        <summary>Prices and their ages</summary>
        <div className="table-wrap">
          <table data-testid="oracle-table">
            <thead>
              <tr>
                <th scope="col">Asset</th>
                <th scope="col">Source</th>
                <th scope="col">Price</th>
                <th scope="col">Age</th>
              </tr>
            </thead>
            {check.assets.map((a) => (
              <Asset key={a.symbol} a={a} oracle={check.oracle} />
            ))}
          </table>
        </div>
      </details>
    </div>
  );
}

function Asset({ a, oracle }: { a: AssetCheck; oracle: string }) {
  const readable = a.providers.filter((p) => p.price !== null);
  const silent = a.providers.filter((p) => p.price === null);
  return (
    <tbody>
      <tr>
        <th scope="row">{a.code}</th>
        <td>
          <Contract id={oracle}>The pool's oracle</Contract>
        </td>
        <td className="n">{a.poolPrice === null ? "none" : fmtUsd(a.poolPrice)}</td>
        <td className="n">{a.poolAgeS === null ? "" : fmtAge(a.poolAgeS)}</td>
      </tr>
      {readable.map((p) => (
        <tr key={p.provider}>
          <th scope="row">{a.symbol}</th>
          <td>
            <Contract id={p.contract}>{p.provider}</Contract>
            {p.fresh ? "" : " (stale, not counted)"}
          </td>
          <td className="n">{fmtUsd(p.price!)}</td>
          <td className="n">{fmtAge(p.ageS!)}</td>
        </tr>
      ))}
      <tr>
        <th scope="row">{a.symbol}</th>
        <td>Median{a.deviationPct === null ? "" : `, pool ${signed(a.deviationPct)}`}</td>
        <td className="n">{a.median === null ? "none" : fmtUsd(a.median)}</td>
        <td />
      </tr>
      {silent.map((p) => (
        <tr key={p.provider}>
          <th scope="row">{a.symbol}</th>
          <td colSpan={3} className="none">
            <Contract id={p.contract}>{p.provider}</Contract>: {p.note}
          </td>
        </tr>
      ))}
    </tbody>
  );
}

const Contract = ({ id, children }: { id: string; children: string }) => (
  <a href={`${EXPLORER}/contract/${id}`} target="_blank" rel="noreferrer">
    {children}
  </a>
);
