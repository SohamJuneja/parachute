import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  borrowFor,
  DEFAULTS,
  fmtAmount,
  fmtHf,
  hfFrom,
  keeperLabel,
  LIMITS,
  type Loan,
  parseAmount,
  publicKeepers,
  type Settings,
  settingsProblems,
  S7,
  type StressInput,
  stressTest,
} from "@parachute/core";
import { EventLog, Gauge } from "../components.tsx";
import { KeeperBadge } from "../KeeperBadge.tsx";
import { StressPanel } from "../StressPanel.tsx";
import { EXPLORER, type ProtectSession, type ProtectState, short, stageOf, st } from "./session.ts";
import keeperConfig from "../../../deployments/public-keeper.json";

/** The public keepers (deployments/public-keeper.json), so the history can name the one that landed a rescue. */
const KEEPERS = publicKeepers(keeperConfig);

const DEMO_URL = import.meta.env.BASE_URL;
const hfNum = (v: bigint) => Number(v) / 1e7;
const HF_TEXT = (v: bigint) => (Number(v) / 1e7).toFixed(2);

export function ProtectApp({ session }: { session: ProtectSession }) {
  const s = useSyncExternalStore(
    (cb) => session.subscribe(cb),
    () => session.snapshot,
  );
  const stage = stageOf(s);
  const txUrl = useMemo(() => (h: string) => session.txUrl(h), [session]);

  // Live dashboard: positions every 12 s, history every 30 s.
  useEffect(() => {
    if (!s.account) return;
    const a = setInterval(() => void session.refreshLoan(), 12_000);
    const b = setInterval(() => void session.refreshHistory(), 30_000);
    return () => {
      clearInterval(a);
      clearInterval(b);
    };
  }, [session, s.account]);

  useEffect(() => {
    document.body.dataset.stage = stage;
    document.body.dataset.busy = String(s.busy !== null);
  }, [stage, s.busy]);

  return (
    <div className="page protect">
      <header className="top">
        <div>
          <h1>
            Parachute <span className="muted">/ protect a loan of your own</span>
          </h1>
          <p className="tagline">
            Open a Blend loan from your own smart account, keep a PUSD reserve in it, and let any keeper repay a little, early, when the chain says you are falling. Testnet only.
          </p>
          <KeeperBadge />
        </div>
        <div className="controls">
          <a className="back" href={DEMO_URL}>
            Back to the crash demo
          </a>
          <a className="back" href={`${DEMO_URL}break/`} data-testid="break-link">
            Try to break it
          </a>
          {s.signer && <SignerChip s={s} session={session} />}
        </div>
      </header>

      <Progress stage={stage} />

      {s.busy && (
        <p className="caption" data-testid="busy">
          <span className="spinner" aria-hidden="true" />
          {s.busy}
        </p>
      )}
      {s.error && !s.busy && (
        <p className="error-line" data-testid="error">
          {s.error}
        </p>
      )}

      <main className="protect-main">
        {stage === "connect" && <Connect session={session} busy={s.busy !== null} />}
        {stage !== "connect" && !s.ownerFunded && <FundOwner s={s} session={session} />}
        {stage === "deploy" && s.ownerFunded && <Deploy s={s} session={session} />}
        {stage === "fund" && <Fund s={s} session={session} />}
        {stage === "open" && s.loan && <OpenLoan loan={s.loan} session={session} busy={s.busy !== null} />}
        {stage === "protect" && s.loan && (
          <Panel title="Set protection" testid="step-protect">
            <SettingsWithStress loan={s.loan} busy={s.busy !== null} onSubmit={(v) => void session.register(v)} submitLabel="Review: turn on protection" />
          </Panel>
        )}
        {stage === "dashboard" && s.loan && <Dashboard s={s} loan={s.loan} session={session} txUrl={txUrl} />}
      </main>

      {s.pending && <ReadbackModal s={s} session={session} />}

      <div className="bottom">
        <EventLog log={s.log} startedAt={s.log[0]?.at ?? null} txUrl={txUrl} />
        <section className="footnote">
          <h2>How signing works here</h2>
          <ul>
            <li>Your Parachute account is a contract whose owner is your wallet address. Its check asks your wallet to approve each use, and only that use.</li>
            <li>Every action is one transaction from your wallet, so you sign once. Before you sign, this page decodes that exact transaction: every call and every authorization in it.</li>
            <li>The rescue delegate can only repay your own debt from your own reserve, and only when the guard measures your health factor below your trigger. Pause stops it entirely.</li>
            <li>A test key lives in this browser's storage only. The crash drill uses a separate helper key in this tab, never your wallet.</li>
            <li>
              Contracts: pool{" "}
              <a href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
                {short(st.contracts.pool!)}
              </a>
              , guard{" "}
              <a href={`${EXPLORER}/contract/${st.contracts.guard}`} target="_blank" rel="noreferrer">
                {short(st.contracts.guard!)}
              </a>
              , account wasm {st.wasm.account!.slice(0, 8)}. XLM is priced by the shared demo oracle, which the crash demo also moves.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}

// ---------- pieces ----------

function Panel(props: { title: string; testid?: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="panel" data-testid={props.testid}>
      <header>
        <h2>{props.title}</h2>
        {props.aside}
      </header>
      {props.children}
    </section>
  );
}

function SignerChip({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const sg = s.signer!;
  return (
    <div className="chip" data-testid="signer">
      <span className="tag">{sg.kind === "testkey" ? "test key" : sg.label}</span>{" "}
      <a className="mono" href={`${EXPLORER}/account/${sg.address}`} target="_blank" rel="noreferrer">
        {short(sg.address)}
      </a>{" "}
      <button onClick={() => void session.disconnect()} disabled={s.busy !== null}>
        {sg.kind === "testkey" ? "Stop" : "Disconnect"}
      </button>
    </div>
  );
}

const STAGES: { id: string; label: string }[] = [
  { id: "connect", label: "Connect" },
  { id: "deploy", label: "Deploy account" },
  { id: "fund", label: "Fund it" },
  { id: "open", label: "Supply and borrow" },
  { id: "protect", label: "Set protection" },
  { id: "dashboard", label: "Dashboard" },
];

function Progress({ stage }: { stage: string }) {
  const at = STAGES.findIndex((x) => x.id === stage);
  return (
    <ol className="strip steps6" aria-label="Steps">
      {STAGES.map((x, i) => (
        <li key={x.id} className={i < at ? "done" : i === at ? "current active" : "todo"}>
          <span className="price">{i + 1}</span>
          <span className="label">{x.label}</span>
        </li>
      ))}
    </ol>
  );
}

function Connect({ session, busy }: { session: ProtectSession; busy: boolean }) {
  return (
    <Panel title="Connect" testid="step-connect">
      <p>Connect a Stellar wallet set to Testnet (Varial, xBull, Albedo, Lobstr and others through Stellar Wallets Kit). It becomes the owner of your Parachute account.</p>
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => void session.connect()} data-testid="connect-wallet">
          Connect a wallet
        </button>
        <button disabled={busy} onClick={() => void session.useTestKey()} data-testid="use-test-key">
          Try with a test key
        </button>
      </div>
      <p className="muted">
        No extension? The test key is a throwaway testnet key made in this browser and funded by friendbot. You still review every transaction before it is signed.
      </p>
    </Panel>
  );
}

function FundOwner({ s, session }: { s: ProtectState; session: ProtectSession }) {
  return (
    <Panel title="Fund your wallet on testnet" testid="fund-owner">
      <p>{short(s.signer!.address)} does not exist on testnet yet. Friendbot gives it 10,000 testnet XLM. No signature needed.</p>
      <button className="primary" disabled={s.busy !== null} onClick={() => void session.fundOwner()} data-testid="fund-owner-button">
        Fund with friendbot
      </button>
    </Panel>
  );
}

function Deploy({ s, session }: { s: ProtectState; session: ProtectSession }) {
  return (
    <Panel title="Deploy your Parachute account" testid="step-deploy">
      <p>A smart account owned by your wallet. Your Blend loan and its PUSD reserve live in it. It names the Parachute rescue delegate, which you can pause at any time.</p>
      {s.accounts.length > 0 && <p className="muted">You already have {s.accounts.length} account(s); this opens slot {s.slot}.</p>}
      <button className="primary" disabled={s.busy !== null} onClick={() => void session.deploy()} data-testid="deploy">
        Review: deploy my account
      </button>
    </Panel>
  );
}

function Fund({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const [amount, setAmount] = useState("5000");
  const v = parseAmount(amount);
  const max = s.loan ? s.loan.ownerXlm - 50n * S7 : 0n;
  const bad = v === null || v <= 0n ? "Enter an amount of XLM." : v > max ? `Your wallet can send at most ${fmtAmount(max > 0n ? max : 0n)} XLM (it keeps 50 for fees and reserves).` : null;
  return (
    <Panel title="Fund your account with testnet XLM" testid="step-fund">
      {s.signer!.kind === "testkey" ? (
        <>
          <p>Friendbot sends 10,000 testnet XLM straight to your account. No signature needed.</p>
          <button className="primary" disabled={s.busy !== null} onClick={() => void session.friendbotAccount()} data-testid="friendbot-account">
            Fund my account with friendbot
          </button>
        </>
      ) : (
        <>
          <p>Send XLM from your wallet to your account. It becomes your collateral in the next step.</p>
          <label className="field">
            <span>XLM to send</span>
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" data-testid="fund-amount" />
          </label>
          <p className="muted">Wallet balance: {s.loan ? fmtAmount(s.loan.ownerXlm) : "-"} XLM.</p>
          {bad && <p className="warn-line">{bad}</p>}
          <button className="primary" disabled={s.busy !== null || bad !== null} onClick={() => v && void session.fund(v)} data-testid="fund">
            Review: send XLM
          </button>
        </>
      )}
    </Panel>
  );
}

function OpenLoan({ loan, session, busy }: { loan: Loan; session: ProtectSession; busy: boolean }) {
  const m = loan.market;
  const maxColl = loan.accountXlm;
  const [coll, setColl] = useState(() => fmtAmount(maxColl, 0).replace(/,/g, ""));
  const c = parseAmount(coll);
  const suggested = c ? borrowFor(c, DEFAULTS.openHf, m) : 0n;
  const [borrow, setBorrow] = useState<string | null>(null);
  const b = parseAmount(borrow ?? fmtAmount(suggested, 0).replace(/,/g, ""));
  const hf = c && b ? hfFrom(c, b, m) : 0n;
  const problems: string[] = [];
  if (!c || c <= 0n) problems.push("Enter the XLM to supply.");
  else if (c > maxColl) problems.push(`Your account holds ${fmtAmount(maxColl)} XLM.`);
  if (!b || b <= 0n) problems.push("Enter the PUSD to borrow.");
  else if (hf <= 11_000_000n) problems.push(`That borrow opens at HF ${fmtHf(hf)}. Keep it above 1.10 so the loan starts above the trigger range.`);
  return (
    <Panel title="Supply collateral and borrow PUSD" testid="step-open">
      <p>
        XLM is ${fmtAmount(m.xlmPrice, 4)} on the demo oracle. Blend counts {Number(m.cXlm) / 1e5}% of your XLM as borrowing power. One transaction supplies the XLM and borrows the PUSD.
      </p>
      <div className="fields">
        <label className="field">
          <span>XLM collateral</span>
          <input value={coll} onChange={(e) => setColl(e.target.value)} inputMode="decimal" data-testid="collateral" />
        </label>
        <label className="field">
          <span>PUSD to borrow</span>
          <input value={borrow ?? fmtAmount(suggested, 0).replace(/,/g, "")} onChange={(e) => setBorrow(e.target.value)} inputMode="decimal" data-testid="borrow" />
        </label>
        <div className="field readout">
          <span>Health factor at open</span>
          <strong data-testid="hf-estimate">{hf ? fmtHf(hf) : "-"}</strong>
        </div>
      </div>
      <p className="muted">The borrowed PUSD stays in your account as the reserve rescues are paid from. You can withdraw part of it later.</p>
      {problems.map((p) => (
        <p className="warn-line" key={p}>
          {p}
        </p>
      ))}
      <button className="primary" disabled={busy || problems.length > 0} onClick={() => c && b && void session.open(c, b, hf)} data-testid="open">
        Review: supply and borrow
      </button>
    </Panel>
  );
}

const stressInput = (loan: Loan, v: Settings): StressInput => ({ collateralXlm: loan.collateralXlm, debtPusd: loan.debtPusd, reservePusd: loan.reservePusd, ...v });

/** The settings form with the stress test under it, fed by the loan and whatever the form holds now. */
function SettingsWithStress(props: { loan: Loan; busy: boolean; onSubmit: (s: Settings) => void; submitLabel: string; initial?: Settings }) {
  const [v, setV] = useState<Settings | null>(null);
  const shown = v ?? props.initial ?? null;
  return (
    <>
      <SettingsForm {...props} onValues={setV} />
      {shown && (
        <StressPanel
          compact
          title="Stress test for these settings"
          initial={stressInput(props.loan, shown)}
          market={props.loan.market}
          currentPrice={props.loan.market.xlmPrice}
          marketNote="Uses this pool's live factors and interest rates, and the amounts above."
        />
      )}
    </>
  );
}

function SettingsForm(props: { loan: Loan; busy: boolean; onSubmit: (s: Settings) => void; submitLabel: string; initial?: Settings; onValues?: (v: Settings) => void }) {
  const { loan } = props;
  const init = props.initial ?? { trigger: DEFAULTS.trigger, target: DEFAULTS.target, cap: ((loan.debtPusd * 3n) / 10n / S7) * S7 || 100n * S7 };
  const [trigger, setTrigger] = useState(HF_TEXT(init.trigger));
  const [target, setTarget] = useState(HF_TEXT(init.target));
  const [cap, setCap] = useState(fmtAmount(init.cap, 0).replace(/,/g, ""));
  const v = { trigger: parseAmount(trigger) ?? 0n, target: parseAmount(target) ?? 0n, cap: parseAmount(cap) ?? 0n };
  const problems = settingsProblems(v);
  const vKey = `${v.trigger}/${v.target}/${v.cap}`;
  useEffect(() => props.onValues?.(v), [vKey]);
  // The first rescue exactly as the guard would size it (packages/core/src/stress.ts).
  const first = problems.length === 0 && loan.debtPusd > 0n ? (stressTest(stressInput(loan, v), loan.market).rescues[0] ?? null) : null;
  const reserveShort = first !== null && first.amount < v.cap && first.hfAfter !== null && first.hfAfter < v.target;
  return (
    <div className="settings">
      <div className="fields">
        <label className="field">
          <span>Trigger</span>
          <input value={trigger} onChange={(e) => setTrigger(e.target.value)} inputMode="decimal" data-testid="trigger" />
          <small>
            Rescues may start once your health factor falls below this. {HF_TEXT(LIMITS.triggerMin)} to {HF_TEXT(LIMITS.triggerMax)}.
          </small>
        </label>
        <label className="field">
          <span>Target</span>
          <input value={target} onChange={(e) => setTarget(e.target.value)} inputMode="decimal" data-testid="target" />
          <small>A rescue repays just enough to lift the health factor back to this. Above the trigger, at most {HF_TEXT(LIMITS.targetMax)}.</small>
        </label>
        <label className="field">
          <span>Cap (PUSD)</span>
          <input value={cap} onChange={(e) => setCap(e.target.value)} inputMode="decimal" data-testid="cap" />
          <small>The most one rescue may repay from your reserve, whatever the target asks for.</small>
        </label>
      </div>
      <p className="reserve-line" data-testid="reserve-line">
        Reserve: <strong>{fmtAmount(loan.reservePusd)} PUSD</strong> in your account. Rescues and their keeper fee are paid from it.
        {first && (
          <>
            {" "}
            With this debt ({fmtAmount(loan.debtPusd)} PUSD), the first rescue fires below XLM ${fmtAmount(first.price, 7)} and repays {fmtAmount(first.amount, 7)} PUSD
            {first.amount === v.cap ? " (held to the cap)" : ""}, plus a {fmtAmount(first.fee, 7)} PUSD fee.
          </>
        )}
      </p>
      {reserveShort && <p className="warn-line">Your reserve is below one full rescue. A rescue can only spend what the reserve holds, so it would repay less.</p>}
      {problems.map((p) => (
        <p className="warn-line" key={p}>
          {p}
        </p>
      ))}
      <button className="primary" disabled={props.busy || problems.length > 0} onClick={() => props.onSubmit(v)} data-testid="settings-submit">
        {props.submitLabel}
      </button>
    </div>
  );
}

function Dashboard({ s, loan, session, txUrl }: { s: ProtectState; loan: Loan; session: ProtectSession; txUrl: (h: string) => string }) {
  const [editing, setEditing] = useState(false);
  const [withdraw, setWithdraw] = useState("");
  const [repay, setRepay] = useState("");
  const busy = s.busy !== null;
  const cfg = loan.config!;
  const hf = hfNum(loan.hf);
  const on = !loan.paused && loan.delegate !== null;
  const w = parseAmount(withdraw);
  const r = parseAmount(repay);
  // A settings change that landed closes the form.
  const cfgKey = `${cfg.trigger}/${cfg.target}/${cfg.cap}`;
  useEffect(() => setEditing(false), [cfgKey]);
  const status = loan.auctionOpen ? "Blend liquidation auction open" : on ? "Protection on" : "Protection paused";
  return (
    <>
      <section className={`card dash ${hf < 1 ? "red" : hf < hfNum(cfg.trigger) ? "amber" : "green"}`} data-testid="dashboard">
        <header>
          <h2>Your loan</h2>
          <span className={`status ${on ? "on" : "off"}`} data-testid="protection-status">
            {status}
          </span>
        </header>
        <div className="dash-grid">
          <Gauge hf={loan.debtPusd > 0n ? hf : 1e9} trigger={hfNum(cfg.trigger)} />
          <dl className="stats">
            <div>
              <dt>Collateral (XLM)</dt>
              <dd data-testid="collateral-value">{fmtAmount(loan.collateralXlm)}</dd>
            </div>
            <div>
              <dt>Debt (PUSD)</dt>
              <dd data-testid="debt-value">{fmtAmount(loan.debtPusd)}</dd>
            </div>
            <div>
              <dt>Reserve (PUSD)</dt>
              <dd data-testid="reserve-value">{fmtAmount(loan.reservePusd)}</dd>
            </div>
            <div>
              <dt>Health factor</dt>
              <dd data-testid="hf-value">{fmtHf(loan.hf)}</dd>
            </div>
          </dl>
        </div>
        <p className="note">
          Trigger {fmtHf(cfg.trigger)}, target {fmtHf(cfg.target)}, cap {fmtAmount(cfg.cap)} PUSD. XLM ${fmtAmount(loan.market.xlmPrice, 4)}.{" "}
          <a href={`${EXPLORER}/contract/${loan.account}`} target="_blank" rel="noreferrer">
            Account {short(loan.account)}
          </a>
        </p>
        <div className="actions">
          {loan.paused ? (
            <button className="primary" disabled={busy} onClick={() => void session.pause(false)} data-testid="resume">
              Resume protection
            </button>
          ) : (
            <button disabled={busy} onClick={() => void session.pause(true)} data-testid="pause">
              Pause protection
            </button>
          )}
          <button disabled={busy} onClick={() => setEditing(!editing)} data-testid="change-settings">
            {editing ? "Close settings" : "Change settings"}
          </button>
        </div>
        {editing && (
          <SettingsWithStress loan={loan} busy={busy} initial={cfg} onSubmit={(v) => void session.register(v)} submitLabel="Review: change settings" />
        )}
        <div className="money">
          <div className="field-row">
            <label className="field">
              <span>Withdraw reserve (PUSD to your wallet)</span>
              <input value={withdraw} onChange={(e) => setWithdraw(e.target.value)} placeholder={fmtAmount(loan.reservePusd).replace(/,/g, "")} data-testid="withdraw-amount" />
            </label>
            {loan.ownerPusd === null ? (
              <button disabled={busy} onClick={() => void session.trustline()} data-testid="trustline">
                Add PUSD to my wallet first
              </button>
            ) : (
              <button disabled={busy || !w || w <= 0n || w > loan.reservePusd} onClick={() => w && void session.withdraw(w)} data-testid="withdraw">
                Withdraw
              </button>
            )}
          </div>
          <div className="field-row">
            <label className="field">
              <span>Repay debt from the reserve (PUSD)</span>
              <input value={repay} onChange={(e) => setRepay(e.target.value)} placeholder={fmtAmount(loan.debtPusd < loan.reservePusd ? loan.debtPusd : loan.reservePusd).replace(/,/g, "")} data-testid="repay-amount" />
            </label>
            <button disabled={busy || !r || r <= 0n || r > loan.reservePusd} onClick={() => r && void session.repay(r)} data-testid="repay">
              Repay
            </button>
          </div>
          {loan.ownerPusd !== null && <p className="muted">Your wallet holds {fmtAmount(loan.ownerPusd)} PUSD.</p>}
        </div>
      </section>

      <section className="panel history" data-testid="history">
        <header>
          <h2>Rescue history</h2>
          <span className="muted">{s.historyState === "scanning" ? "scanning the guard's rescue events..." : "from the guard's rescue events"}</span>
        </header>
        {s.history.length === 0 ? (
          <p className="muted">No rescues yet. A keeper can rescue this loan only when its health factor is below {fmtHf(cfg.trigger)}{loan.paused ? " and protection is on" : ""}.</p>
        ) : (
          <ol>
            {s.history.map((l) => (
              <li key={l.hash} data-testid="history-line">
                <span className="t">{new Date(l.closedAt).toLocaleString()}</span>
                <span>
                  HF {fmtHf(l.hfBefore)} to {fmtHf(l.hfAfter)}, {l.repaid !== undefined ? `repaid ${fmtAmount(l.repaid)}` : `amount sent ${fmtAmount(l.sent)}`} PUSD.{" "}
                  {keeperLabel(KEEPERS, l.keeper) ? `Landed by the ${keeperLabel(KEEPERS, l.keeper)} (` : "Keeper "}
                  <a className="mono" href={`${EXPLORER}/account/${l.keeper}`} target="_blank" rel="noreferrer" data-testid="history-keeper">
                    {short(l.keeper)}
                  </a>
                  {keeperLabel(KEEPERS, l.keeper) ? "), which was" : ""}{" "}
                  paid {fmtAmount(l.fee, 4)} PUSD.{l.auctionCancelled ? " It also cancelled a liquidation auction." : ""}
                </span>
                <a className="txlink" href={txUrl(l.hash)} target="_blank" rel="noreferrer">
                  tx {l.hash.slice(0, 8)}
                </a>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="panel drill" data-testid="drill">
        <header>
          <h2>Crash drill (testnet)</h2>
        </header>
        <p>
          Drops XLM on the shared demo oracle until this loan is below its trigger, lets a helper key in this tab rescue it as the keeper, then puts the price back. No wallet signature. Takes
          about a minute.
        </p>
        <div className="row">
          <button disabled={busy} onClick={() => void session.drill()} data-testid="drill-run">
            Run the crash drill
          </button>
          <button disabled={busy} onClick={() => session.openAnother()} data-testid="open-another">
            Open another loan
          </button>
        </div>
      </section>
    </>
  );
}

function ReadbackModal({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const p = s.pending!;
  const signer = s.signer!;
  const busy = s.busy !== null;
  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-labelledby="rb-title">
      <div className="modal" data-testid="readback">
        <h2 id="rb-title">{p.plan.title}</h2>
        <ul className="summary">
          {p.plan.summary.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <h3>What you are signing</h3>
        <dl className="rb">
          <dt>Network</dt>
          <dd>Stellar Testnet</dd>
          <dt>From (pays the fee)</dt>
          <dd className="mono">{p.rb.source}</dd>
          <dt>Maximum network fee</dt>
          <dd>{p.rb.fee} XLM</dd>
          <dt>Call</dt>
          <dd>
            {p.rb.calls.map((c) => (
              <div key={c} className="mono small" data-testid="rb-call">
                {c}
              </div>
            ))}
          </dd>
          {p.rb.auths.length > 0 && (
            <>
              <dt>Authorizations</dt>
              <dd>
                {p.rb.auths.map((c, i) => (
                  <div key={`${i}-${c}`} className={`mono small ${c.endsWith(":") ? "who" : ""}`} data-testid="rb-auth">
                    {c}
                  </div>
                ))}
              </dd>
            </>
          )}
        </dl>
        <p className="muted">
          {signer.kind === "wallet"
            ? `${signer.label} will show this transaction too. One signature covers all of it.`
            : "The test key in this browser signs it. One signature covers all of it."}
        </p>
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => void session.confirm()} data-testid="sign">
            {signer.kind === "wallet" ? `Sign with ${signer.label}` : "Sign with the test key"}
          </button>
          <button disabled={busy} onClick={() => session.cancel()} data-testid="cancel">
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
