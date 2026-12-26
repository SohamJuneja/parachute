import type { ReactNode } from "react";
import type { LogEntry } from "./demo/engine.ts";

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
