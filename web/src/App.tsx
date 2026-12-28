import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Altimeter, type Lane } from "./Altimeter.tsx";
import { EventLog } from "./components.tsx";
import { DemoRun, fmt, STEPS } from "./demo/engine.ts";
import { KeeperBadge } from "./KeeperBadge.tsx";
import { HowItWorks, KeeperNote, LaneReadout, RECORDED, RECORDED_LOG, RecordedTag, Result, WhatIsReal, Why } from "./landing.tsx";
import { StressPanel } from "./StressPanel.tsx";

const S7 = 10_000_000n;
/** The demo loan (scripts/demo.ts, web/src/demo/engine.ts): 10,000 XLM, 1,710 PUSD, 400 PUSD kept, 1.05 / 1.15 / 500. */
const DEMO_LOAN = { collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, reservePusd: 400n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 };
const TRIGGER = 1.05;
const TARGET = 1.15;
/** Both demo loans open at HF 1.25: 10,000 XLM x $0.30 x 0.75 against 1,710 PUSD / 0.95. */
const START_HF = 1.25;
const BASE = import.meta.env.BASE_URL;
const hf = (v: bigint) => Number(v) / 1e7;

export function App() {
  const [run, setRun] = useState(() => new DemoRun());
  const s = useSyncExternalStore(
    (cb) => run.subscribe(cb),
    () => run.snapshot,
  );
  const busy = s.active !== null;
  // Before any run the readouts show the last recorded full run; pressing run clears them.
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
          ? `This is how our last full run on testnet ended (${RECORDED.date}): the protected loan rescued under its canopy, the unprotected one liquidated by a real liquidator. Press run to open two fresh loans at HF ${START_HF.toFixed(2)} and drop XLM from $0.30 yourself, live.`
          : "Two identical Blend loans. One has a Parachute. Press run and watch XLM fall.";
  const elapsed = s.startedAt && s.finishedAt ? ((s.finishedAt - s.startedAt) / 1000).toFixed(0) : null;

  const pNote = recorded
    ? `Rescued at the trigger. It kept all its XLM and paid a ${RECORDED.rescueFee.replace(/0+$/, "")} PUSD fee.`
    : s.rescueHash !== null
      ? "Rescued by you at the trigger. It kept all of its XLM."
      : s.cards.protected
        ? "Rescue delegate on. Below the deploy line any keeper may repay a little, early."
        : "Same loan, with a rescue delegate and a guard registration.";
  const uNote = recorded
    ? `Liquidated. A liquidator filled its auction at k = ${RECORDED.k} and took part of its XLM at a discount.`
    : s.cards.unprotected?.auctionOpen
      ? "On the ground: a liquidation auction is open and its XLM is for sale at a discount."
      : s.auction
        ? "Live position unchanged: this page deletes the auction instead of waiting about 15 minutes for a liquidator."
        : s.cards.unprotected
          ? "No delegate. Nobody can repay for it."
          : "Same loan, no rescue delegate.";

  // The altimeter. Before a run it shows how the recorded run ended; during a run, the live
  // health factors, starting from the loans' opening height until their numbers arrive.
  const xlmLost = (held: bigint) => fmt.num(10_000n * S7 - held, 0);
  const opened = !recorded && s.cards.protected !== null;
  const pHf = recorded ? hf(RECORDED.protected.hf) : s.cards.protected ? hf(s.cards.protected.hf) : START_HF;
  const uHf = recorded ? hf(RECORDED.unprotected.hf) : s.cards.unprotected ? hf(s.cards.unprotected.hf) : START_HF;
  const projected = s.result?.projections[0] ?? null;
  // Once its auction has opened, the unprotected loan stays on the ground: a fill takes
  // collateral and lifts its HF again, but it has been liquidated.
  const uDown = recorded || (opened && (uHf < 1 || s.auction !== null));
  const lanes: [Lane, Lane] = [
    {
      name: "Protected",
      hf: pHf,
      state: recorded || s.rescueHash !== null ? "canopy" : opened && pHf < TRIGGER ? "falling" : "ready",
      note: recorded || s.rescueHash !== null ? "canopy open" : opened && pHf < TRIGGER ? "deploying" : undefined,
    },
    {
      name: "Unprotected",
      hf: uHf,
      state: uDown ? "ground" : opened && uHf < TRIGGER ? "falling" : "ready",
      reading: recorded || projected ? "liquidated" : undefined,
      note: recorded
        ? `lost ${xlmLost(RECORDED.unprotected.xlmHeld)} XLM`
        : projected
          ? `projected: loses ${xlmLost(projected.xlmHeld)} XLM`
          : uDown
            ? "auction open"
            : undefined,
    },
  ];
  const price = s.price ?? (recorded ? STEPS[3]!.price : STEPS[0]!.price);
  const altLabel = `Altimeter${recorded ? `, the end of our last full run (${RECORDED.date})` : ""}. Protected loan at HF ${pHf.toFixed(3)}${lanes[0].state === "canopy" ? ", canopy open" : ""}; unprotected loan ${lanes[1].state === "ground" ? `on the ground, ${lanes[1].reading ?? "auction open"}${lanes[1].note && lanes[1].reading ? `, ${lanes[1].note}` : ""}` : `at HF ${uHf.toFixed(3)}`}. Deploy line at ${TRIGGER.toFixed(2)}, target ${TARGET.toFixed(2)}, ground at 1.00.`;

  return (
    <div className="app lp">
      <a className="skip" href="#demo">
        Skip to the live demo
      </a>
      <header className="masthead">
        <a className="wordmark" href={BASE}>
          Parachute
        </a>
        <nav aria-label="Pages">
          <a href={`${BASE}protect/`}>Protect a loan</a>
          <a href={`${BASE}break/`}>Try to break it</a>
          <a href="https://github.com/SohamJuneja/parachute" target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
      </header>

      <main>
        <section className="hero" id="demo" aria-label="Live demo">
          <div className="hero-left">
            <div className="hero-copy">
              <h1>Blend liquidates you at the bottom. Parachute repays a little, early.</h1>
              <p className="lead">From your own reserve, sent by anyone, and only when the chain says your loan is falling. Two identical loans on Stellar testnet; one has a Parachute.</p>
              <KeeperBadge />
            </div>
            <div className="hero-readout">
              <p className="price-label">XLM price</p>
              <p className="price num" data-testid="price">
                {fmt.price(price)}
              </p>
              {s.status === "done" || s.status === "error" ? (
                <button className="btn cord" onClick={() => setRun(new DemoRun())} data-testid="again">
                  Run again
                </button>
              ) : (
                <button className="btn cord" disabled={busy} onClick={() => void run.runAll()} data-testid="run">
                  {s.waiting ? "Waiting for the oracle..." : busy ? "Running..." : s.done === 0 ? "Run it yourself (about 2.5 min)" : "Run the rest"}
                </button>
              )}
            </div>
            <p className="hero-caption" data-testid="caption" aria-live="polite">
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
            <ol className="hero-steps" aria-label="Price path, step by step">
              {STEPS.map((step, i) => {
                const state = i === s.active ? "now" : i < s.done ? "done" : "todo";
                return (
                  <li key={step.id} className={state}>
                    <button disabled={busy || i !== s.done || s.status === "error"} onClick={() => void run.runStep(i)}>
                      <span className="step-price num">{fmt.price(step.price)}</span>
                      <span className="step-label">{step.label}</span>
                      <span className="visually-hidden">{state === "done" ? ", done" : state === "now" ? ", running" : ""}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <div className="hero-keeper">
              <KeeperNote s={s} txUrl={txUrl} />
            </div>
          </div>

          <div className="hero-right">
            <div className="hero-alt">
              <Altimeter lanes={lanes} trigger={TRIGGER} target={TARGET} label={altLabel} />
            </div>
            <section className="hero-lanes" aria-labelledby="lanes-h">
              <h2 id="lanes-h" className="lanes-title">
                {recorded ? `From our last full run (${RECORDED.date})` : "This run, live"}
              </h2>
                <LaneReadout
                  id="protected"
                  title="Protected"
                  card={recorded ? RECORDED.protected : s.cards.protected}
                  account={recorded ? RECORDED.accounts.protected : s.accounts.protected}
                  note={pNote}
                  recorded={recorded ? { change: RECORDED.protectedChange, bad: false, links: [{ label: "rescue tx", url: RECORDED.txs.rescue }] } : undefined}
                />
                <LaneReadout
                  id="unprotected"
                  title="Unprotected"
                  card={recorded ? RECORDED.unprotected : s.cards.unprotected}
                  account={recorded ? RECORDED.accounts.unprotected : s.accounts.unprotected}
                  note={uNote}
                  projection={recorded ? null : (s.result?.projections[0] ?? null)}
                  recorded={
                    recorded
                      ? {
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
            </section>
          </div>
        </section>

        <Result s={s} />

        <section className="prose next" aria-labelledby="next-h">
          <h2 id="next-h">Your own loan</h2>
          <p>
            Open a loan inside a Parachute account with a testnet wallet,{" "}
            <a href={`${BASE}protect/#move`} data-testid="move-link">
              or move the one you already have
            </a>
            , set your reserve and trigger, and watch a public keeper stand by. Or attack the contracts first.
          </p>
          <p className="cta-row">
            <a className="cta" href={`${BASE}protect/`} data-testid="protect-link">
              Protect a loan of your own
            </a>
            <a className="cta" href={`${BASE}break/`} data-testid="break-link">
              Try to break it
            </a>
          </p>
        </section>

        <Why />

        <HowItWorks />

        <div className="prose stress-wrap">
          <StressPanel
            initial={DEMO_LOAN}
            currentPrice={s.price ?? 3_000_000n}
            title="Push the price further"
            marketNote="Uses the demo pool's factors (XLM c_factor 0.75, PUSD l_factor 0.95) with interest rates at 1.0."
          />
        </div>

        <div className="prose log-wrap">
          <EventLog log={s.log} startedAt={s.startedAt} txUrl={txUrl} recorded={recorded ? { tag: <RecordedTag />, entries: RECORDED_LOG } : undefined} />
        </div>

        <WhatIsReal />
      </main>
    </div>
  );
}
