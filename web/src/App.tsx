import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AccountCard, EventLog, Footnote, KeeperPanel, PriceStrip, ResultBanner } from "./components.tsx";
import { DemoRun, fmt, STEPS } from "./demo/engine.ts";
import { HowItWorks, RECORDED, RECORDED_LOG, RecordedTag, WhyStrip } from "./landing.tsx";
import { StressPanel } from "./StressPanel.tsx";

const S7 = 10_000_000n;
/** The demo loan (scripts/demo.ts, web/src/demo/engine.ts): 10,000 XLM, 1,710 PUSD, 400 PUSD kept, 1.05 / 1.15 / 500. */
const DEMO_LOAN = { collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, reservePusd: 400n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 };
import { KeeperBadge } from "./KeeperBadge.tsx";

export function App() {
  const [run, setRun] = useState(() => new DemoRun());
  const s = useSyncExternalStore(
    (cb) => run.subscribe(cb),
    () => run.snapshot,
  );
  const busy = s.active !== null;
  // Before any run the cards show the last recorded full run; pressing run clears them.
  const recorded = s.status === "idle" && s.done === 0 && !busy && !s.waiting;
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
        : recorded
          ? `Two identical Blend loans, one with a Parachute. The cards show our last full run on testnet (${RECORDED.date}), where a liquidator really filled the unprotected loan. Run it yourself to watch XLM fall live.`
          : "Two identical Blend loans. One has a Parachute. Press the button and watch XLM fall.";
  const elapsed = s.startedAt && s.finishedAt ? ((s.finishedAt - s.startedAt) / 1000).toFixed(0) : null;

  const pNote = recorded
    ? `Rescued at the trigger: it kept all its XLM and paid a ${RECORDED.rescueFee.replace(/0+$/, "")} PUSD fee.`
    : s.rescueHash !== null
      ? "Rescued by you at the trigger. It kept all of its XLM."
      : s.cards.protected
        ? "Rescue delegate on. The guard lets any keeper repay a little, early."
        : "Same loan, with a rescue delegate and a guard registration.";
  const uNote = recorded
    ? `Liquidated: a liquidator filled its auction at k = ${RECORDED.k} and took part of its XLM at a discount.`
    : s.cards.unprotected?.auctionOpen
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
          </a>{" "}
          <a className="protect-link break-link" href={`${import.meta.env.BASE_URL}break/`} data-testid="break-link">
            Try to break it
          </a>
          <KeeperBadge />
        </div>
        <div className="controls">
          {s.status === "done" || s.status === "error" ? (
            <button className="primary" onClick={() => setRun(new DemoRun())} data-testid="again">
              Run again
            </button>
          ) : (
            <button className="primary" disabled={busy} onClick={() => void run.runAll()} data-testid="run">
              {s.waiting ? "Waiting for the oracle..." : busy ? "Running..." : s.done === 0 ? "Run it yourself (about 2.5 min)" : "Run the rest"}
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

      <WhyStrip />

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
        <AccountCard
          title="PROTECTED"
          subtitle="rescue delegate on"
          card={recorded ? RECORDED.protected : s.cards.protected}
          account={recorded ? RECORDED.accounts.protected : s.accounts.protected}
          note={pNote}
          recorded={recorded ? { tag: <RecordedTag />, change: RECORDED.protectedChange, bad: false, links: [{ label: "rescue tx", url: RECORDED.txs.rescue }] } : undefined}
        />
        <AccountCard
          title="UNPROTECTED"
          subtitle="no delegate"
          card={recorded ? RECORDED.unprotected : s.cards.unprotected}
          account={recorded ? RECORDED.accounts.unprotected : s.accounts.unprotected}
          note={uNote}
          projection={recorded ? null : (s.result?.projections[0] ?? null)}
          recorded={
            recorded
              ? {
                  tag: <RecordedTag />,
                  change: RECORDED.twinChange,
                  bad: true,
                  links: [
                    { label: "auction tx", url: RECORDED.txs.auction },
                    { label: "fill tx", url: RECORDED.txs.fill },
                  ],
                }
              : undefined
          }
        />
        <KeeperPanel s={s} txUrl={txUrl} />
      </main>

      <ResultBanner s={s} />

      <HowItWorks />

      <StressPanel
        initial={DEMO_LOAN}
        currentPrice={s.price ?? 3_000_000n}
        marketNote="Uses the demo pool's factors (XLM c_factor 0.75, PUSD l_factor 0.95) with interest rates at 1.0."
      />

      <div className="bottom">
        <EventLog log={s.log} startedAt={s.startedAt} txUrl={txUrl} recorded={recorded ? { tag: <RecordedTag />, entries: RECORDED_LOG } : undefined} />
        <Footnote />
      </div>
    </div>
  );
}
