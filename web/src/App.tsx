import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AccountCard, EventLog, Footnote, KeeperPanel, PriceStrip, ResultBanner } from "./components.tsx";
import { DemoRun, fmt, STEPS } from "./demo/engine.ts";

export function App() {
  const [run, setRun] = useState(() => new DemoRun());
  const s = useSyncExternalStore(
    (cb) => run.subscribe(cb),
    () => run.snapshot,
  );
  const busy = s.active !== null;
  const txUrl = useMemo(() => (h: string) => run.txUrl(h), [run]);

  useEffect(() => {
    document.body.dataset.status = s.status;
    document.body.dataset.done = String(s.done);
  }, [s.status, s.done]);

  const caption = s.waiting
    ? null
    : s.active !== null
      ? STEPS[s.active]!.caption
      : s.done > 0
        ? STEPS[s.done - 1]!.caption
        : "Two identical Blend loans. One has a Parachute. Press the button and watch XLM fall.";
  const elapsed = s.startedAt && s.finishedAt ? ((s.finishedAt - s.startedAt) / 1000).toFixed(0) : null;

  const pNote =
    s.rescueHash !== null
      ? "Rescued by you at the trigger. It kept all of its XLM."
      : s.cards.protected
        ? "Rescue delegate on. The guard lets any keeper repay a little, early."
        : "Same loan, with a rescue delegate and a guard registration.";
  const uNote = s.cards.unprotected?.auctionOpen
    ? "Liquidation auction open: its XLM is for sale at a discount."
    : s.auction
      ? "Live position unchanged: this page deletes the auction instead of waiting about 15 minutes for a liquidator."
      : s.cards.unprotected
        ? "No delegate. Nobody can repay for it."
        : "Same loan, no rescue delegate.";

  return (
    <div className="page">
      <header className="top">
        <div>
          <h1>Parachute</h1>
          <p className="tagline">
            Blend liquidates you at the bottom. Parachute repays a little, early, from your own reserve. Anyone can pull the cord, only when the chain says you're falling.
          </p>
          <a className="protect-link" href={`${import.meta.env.BASE_URL}protect/`} data-testid="protect-link">
            Protect a loan of your own
          </a>
        </div>
        <div className="controls">
          {s.status === "done" || s.status === "error" ? (
            <button className="primary" onClick={() => setRun(new DemoRun())} data-testid="again">
              Run again
            </button>
          ) : (
            <button className="primary" disabled={busy} onClick={() => void run.runAll()} data-testid="run">
              {s.waiting ? "Waiting for the oracle..." : busy ? "Running..." : s.done === 0 ? "Run the crash" : "Run the rest"}
            </button>
          )}
          <div className="steps" role="group" aria-label="Step by step">
            {STEPS.map((step, i) => (
              <button key={step.id} disabled={busy || i !== s.done || s.status === "error"} onClick={() => void run.runStep(i)} className={i < s.done ? "done" : ""}>
                {i + 1}. {step.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <PriceStrip s={s} />
      <p className="caption" data-testid="caption">
        {busy && <span className="spinner" aria-hidden="true" />}
        {s.waiting ? (
          <span data-testid="waiting">
            Another visitor is running the crash, about {s.waiting.secondsLeft}s left. This run starts by itself when the shared oracle frees.
          </span>
        ) : (
          caption
        )}
        {s.price !== null && <span className="now"> XLM now {fmt.price(s.price)}.</span>}
        {elapsed && <span className="now"> Finished in {elapsed} s.</span>}
      </p>

      <main className="grid">
        <AccountCard title="PROTECTED" subtitle="rescue delegate on" card={s.cards.protected} account={s.accounts.protected} note={pNote} />
        <AccountCard
          title="UNPROTECTED"
          subtitle="no delegate"
          card={s.cards.unprotected}
          account={s.accounts.unprotected}
          note={uNote}
          projection={s.result?.projections[0] ?? null}
        />
        <KeeperPanel s={s} txUrl={txUrl} />
      </main>

      <ResultBanner s={s} />

      <div className="bottom">
        <EventLog log={s.log} startedAt={s.startedAt} txUrl={txUrl} />
        <Footnote />
      </div>
    </div>
  );
}
