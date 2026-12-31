import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  alertsLink,
  borrowFor,
  DEFAULTS,
  defaultSettings,
  fmtAmount,
  fmtHf,
  hfFrom,
  keeperLabel,
  LIMITS,
  type Loan,
  BETWEEN_TRANSACTIONS,
  type MigrateState,
  type OzMove,
  ozMoveStep,
  ozRulesShort,
  LEDGERS_PER_DAY,
  planFromState,
  parseAmount,
  PASSKEY_KIT,
  publicKeepers,
  RESERVE_RESCUES,
  type Settings,
  settingsProblems,
  S7,
  type StressInput,
  stressTest,
  suggestedReserve,
} from "@parachute/core";
import { Altimeter, type LaneState } from "../Altimeter.tsx";
import { EventLog } from "../components.tsx";
import { KeeperBadge } from "../KeeperBadge.tsx";
import { StressPanel } from "../StressPanel.tsx";
import { OracleCheckLine } from "./OracleCheckLine.tsx";
import { EXPLORER, OZ, type ProtectSession, type ProtectState, reserveLow, short, stageOf, st } from "./session.ts";
import keeperConfig from "../../../deployments/public-keeper.json";
import alertsConfig from "../../../deployments/alerts.json";

/** The public keepers (deployments/public-keeper.json), so the history can name the one that landed a rescue. */
const KEEPERS = publicKeepers(keeperConfig);
/** The alerts bot's username (deployments/alerts.json, written by deploy/azure/set-alerts-secret.sh); no link until there is one. */
const ALERTS_BOT: string = alertsConfig.bot;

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
    <div className="app pr">
      <header className="masthead">
        <a className="wordmark" href={DEMO_URL}>
          Parachute
        </a>
        <nav aria-label="Pages">
          <a href={DEMO_URL}>The crash demo</a>
          <a href={`${DEMO_URL}break/`} data-testid="break-link">
            Try to break it
          </a>
          <a href="https://github.com/SohamJuneja/parachute" target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
      </header>

      <div className="pr-intro">
        <div>
          <h1>Protect a loan of your own</h1>
          <p className="lead">
            {s.kind === "oz" && s.ozOwner === "passkey"
              ? "Protect a Blend loan in an OpenZeppelin smart account your passkey owns: no wallet, no extension. Face ID, Touch ID or Windows Hello signs every change to it, and any keeper can repay a little, early, when the chain says you are falling. Testnet only."
              : s.kind === "oz"
              ? "Protect a Blend loan in your OpenZeppelin smart account: add Parachute's policy rules, keep a PUSD reserve in it, and let any keeper repay a little, early, when the chain says you are falling. Testnet only."
              : "Open a Blend loan from your own smart account, keep a PUSD reserve in it, and let any keeper repay a little, early, when the chain says you are falling. Testnet only."}
          </p>
          <KeeperBadge />
        </div>
        {s.signer && <SignerChip s={s} session={session} />}
      </div>

      <Progress stage={stage} oz={s.kind === "oz"} move={s.moving || ((s.walletLoan !== null || s.ozMove !== null) && !s.ignoreWalletLoan)} />

      {s.busy && (
        <p className="pr-busy" data-testid="busy">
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
        {stage === "connect" && <Connect s={s} session={session} busy={s.busy !== null} />}
        {stage !== "connect" && !s.ownerFunded && <FundOwner s={s} session={session} />}
        {stage === "deploy" && s.ownerFunded && (s.kind === "oz" ? (s.ozOwner === "passkey" ? <PasskeyDeploy s={s} session={session} /> : <OzDeploy s={s} session={session} />) : <Deploy s={s} session={session} />)}
        {stage === "rules" && <OzRules s={s} session={session} />}
        {stage === "fund" && <Fund s={s} session={session} />}
        {stage === "open" && s.loan && <OpenLoan loan={s.loan} session={session} busy={s.busy !== null} />}
        {(stage === "deploy" || stage === "rules" || stage === "fund" || stage === "open") && s.ownerFunded && <WalletLoanOffer s={s} session={session} />}
        {stage === "migrate" && (s.kind === "oz" ? <OzMoveLoan s={s} session={session} /> : <MoveLoan s={s} session={session} />)}
        {stage === "reserve" && s.loan && <Reserve s={s} loan={s.loan} session={session} />}
        {stage === "protect" && s.loan && (
          <Panel title="Set protection" testid="step-protect">
            <SettingsWithStress loan={s.loan} busy={s.busy !== null} onSubmit={(v) => void session.register(v)} submitLabel="Review: turn on protection" />
          </Panel>
        )}
        {stage === "dashboard" && s.loan && <Dashboard s={s} loan={s.loan} session={session} txUrl={txUrl} />}
      </main>

      {s.pending && <ReadbackModal s={s} session={session} />}

      <div className="pr-bottom">
        <EventLog log={s.log} startedAt={s.log[0]?.at ?? null} txUrl={txUrl} />
        <section className="pr-notes">
          <h2>How signing works here</h2>
          {s.kind === "oz" && OZ ? (s.ozOwner === "passkey" ? <PasskeyNotes /> : <OzNotes />) : (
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
          )}
        </section>
      </div>
    </div>
  );
}

// ---------- pieces ----------

function Panel(props: { title: string; testid?: string; children: ReactNode }) {
  return (
    <section className="pr-step" data-testid={props.testid}>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}

function SignerChip({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const sg = s.signer!;
  return (
    <div className="chip" data-testid="signer">
      <span className="tag">{sg.kind === "testkey" ? "Test key" : sg.kind === "passkey" ? "Passkey" : sg.label}</span>{" "}
      {sg.kind === "passkey" && <span className="muted small">fee key </span>}
      <a className="mono" href={`${EXPLORER}/account/${sg.address}`} target="_blank" rel="noreferrer">
        {short(sg.address)}
      </a>{" "}
      <button onClick={() => void session.disconnect()} disabled={s.busy !== null}>
        {sg.kind === "wallet" ? "Disconnect" : sg.kind === "passkey" ? "Sign out" : "Stop"}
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
/** The steps when the loan comes from the wallet instead of being opened in the account. */
const MOVE_STAGES: { id: string; label: string }[] = [
  { id: "connect", label: "Connect" },
  { id: "deploy", label: "Deploy account" },
  { id: "migrate", label: "Move my loan" },
  { id: "reserve", label: "Reserve" },
  { id: "protect", label: "Set protection" },
  { id: "dashboard", label: "Dashboard" },
];

/** The OZ path: the smart account, then Parachute's two policy rules, then the same steps. */
const OZ_STAGES: { id: string; label: string }[] = [
  { id: "connect", label: "Connect" },
  { id: "deploy", label: "Smart account" },
  { id: "rules", label: "Policy rules" },
  { id: "fund", label: "Fund it" },
  { id: "open", label: "Supply and borrow" },
  { id: "protect", label: "Set protection" },
  { id: "dashboard", label: "Dashboard" },
];
const OZ_MOVE_STAGES: { id: string; label: string }[] = [
  { id: "connect", label: "Connect" },
  { id: "deploy", label: "Smart account" },
  { id: "rules", label: "Policy rules" },
  { id: "migrate", label: "Move my loan" },
  { id: "reserve", label: "Reserve" },
  { id: "protect", label: "Set protection" },
  { id: "dashboard", label: "Dashboard" },
];

function Progress({ stage, move, oz }: { stage: string; move: boolean; oz: boolean }) {
  const list = oz ? (move ? OZ_MOVE_STAGES : OZ_STAGES) : move ? MOVE_STAGES : STAGES;
  const at = list.findIndex((x) => x.id === stage);
  return (
    <ol className={`pr-steps${list.length === 7 ? " seven" : ""}`} aria-label="Steps">
      {list.map((x, i) => (
        <li key={x.id} className={i < at ? "done" : i === at ? "now" : "todo"} aria-current={i === at ? "step" : undefined}>
          <span className="n">{i + 1}</span>
          <span className="label">{x.label}</span>
        </li>
      ))}
    </ol>
  );
}

function Connect({ s, session, busy }: { s: ProtectState; session: ProtectSession; busy: boolean }) {
  // The landing page links to #move; the page renders after load, so the browser's own jump misses it.
  useEffect(() => {
    if (location.hash === "#move") document.getElementById("move")?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <Panel title="Connect" testid="step-connect">
      {OZ && (
        <fieldset className="kind" disabled={busy}>
          <legend>Which account holds the loan?</legend>
          <label>
            <input type="radio" name="kind" checked={s.kind === "parachute"} onChange={() => session.chooseKind("parachute")} data-testid="kind-parachute" />
            <span>
              <strong>A Parachute account</strong>
              <small>A small smart account this page deploys for your wallet. The default.</small>
            </span>
          </label>
          <label>
            <input type="radio" name="kind" checked={s.kind === "oz" && s.ozOwner === "wallet"} onChange={() => session.chooseKind("oz")} data-testid="kind-oz" />
            <span>
              <strong>I use an OpenZeppelin smart account</strong>
              <small>OpenZeppelin's smart account ({OZ.release}), owned by a regular wallet key. Parachute adds two policy rules to it; nothing else changes.</small>
            </span>
          </label>
          <label>
            <input type="radio" name="kind" checked={s.kind === "oz" && s.ozOwner === "passkey"} onChange={() => session.chooseKind("passkey")} data-testid="kind-passkey" />
            <span>
              <strong>Protect with a passkey</strong>
              <small>
                The same OpenZeppelin smart account, owned by a passkey (Face ID, Touch ID, Windows Hello) through SDF's Smart Account Kit {PASSKEY_KIT.version}. No wallet or extension.
              </small>
            </span>
          </label>
        </fieldset>
      )}
      {s.kind === "oz" && s.ozOwner === "passkey" ? (
        <>
          <p>
            Your passkey becomes the one signer on your smart account and signs every change to it. A key this page keeps in your browser, funded by friendbot, pays the network fees: it sends
            each transaction, and it is no signer on your account.
          </p>
          <div className="row">
            <button className="primary" disabled={busy} onClick={() => void session.usePasskey()} data-testid="use-passkey">
              Continue with a passkey
            </button>
          </div>
          <p className="muted">{PASSKEY_KIT.short}</p>
        </>
      ) : (
      <>
      <p>
        Connect a Stellar wallet set to Testnet (Varial, xBull, Albedo, Lobstr and others through Stellar Wallets Kit).{" "}
        {s.kind === "oz" ? "Its key signs for your OpenZeppelin smart account." : "It becomes the owner of your Parachute account."}
      </p>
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
      <p id="move">
        Already have a Blend loan in your wallet? Connect that wallet. After you deploy your {s.kind === "oz" ? "smart account and add the rules" : "Parachute account"}, the next step moves the loan into it, so a keeper can protect it.
      </p>
      </>
      )}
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
      {s.signer!.kind !== "wallet" ? (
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
      <p className="muted">The borrowed PUSD lands in your account. The next step keeps what the first rescues need as the reserve and offers to send you the rest.</p>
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

function WalletLoanLine({ w }: { w: MigrateState | OzMove }) {
  const [c, d] = "book" in w ? [w.book.wc, w.book.wd] : [w.wc, w.wd];
  return (
    <p data-testid="wallet-loan">
      Your wallet has a Blend loan on this pool: {fmtAmount(c)} XLM collateral, {fmtAmount(d)} PUSD debt, HF {fmtHf(w.walletHf)}.
    </p>
  );
}

/** Before the account holds a loan: point at the wallet's loan, or (test key) offer to make one to move. */
function WalletLoanOffer({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const busy = s.busy !== null;
  const found = s.walletLoan ?? s.ozMove;
  if (found && !s.ignoreWalletLoan) {
    return (
      <Panel title="Already have a Blend loan?" testid="wallet-loan-found">
        <WalletLoanLine w={found} />
        <p className="muted">
          {s.kind === "oz" ? "Set up your smart account and its two rules first. The next step moves this loan into it, so a keeper can protect it." : "Deploy your account first. The next step moves this loan into it, so a keeper can protect it."}
        </p>
      </Panel>
    );
  }
  if (!s.signer || found) return null;
  const testKey = s.signer.kind !== "wallet";
  const keyName = s.signer.kind === "passkey" ? "this tab's fee key" : "test key";
  return (
    <Panel title="Or try moving an existing loan" testid="test-wallet-loan">
      <p>
        Most Blend loans today sit in a plain wallet, where nothing can rescue them. This opens one from {testKey ? keyName : `your ${s.signer.label} wallet`} on the demo pool (up to 5,000
        testnet XLM{s.kind === "oz" ? ", and at most half of what the wallet holds, since the move supplies the same XLM from your wallet before it takes its own back" : ""}; a PUSD trustline first if it has none) so you can try the move. It borrows to HF 1.10 at XLM $0.225, the lowest price the demos set, so another visitor's crash
        cannot push it under the 1.01 floor while you move it. At $0.30 that is about HF 1.47,{" "}
        {s.kind === "oz" ? "a move of two transactions." : "a move of one or two transactions plus one that collects a few stroops of dust back to your wallet."}
        {testKey ? "" : ` ${s.signer.label} shows you each transaction to sign.`}
        {s.signer.kind === "passkey" ? " Your passkey signs the smart account's half of the move; the fee key signs for its own loan." : ""}
      </p>
      <button disabled={busy} onClick={() => void session.makeTestWalletLoan()} data-testid="make-test-wallet-loan">
        Make a test wallet loan
      </button>
    </Panel>
  );
}

// ---------- OpenZeppelin smart accounts ----------

function OzDeploy({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const [addr, setAddr] = useState("");
  const busy = s.busy !== null;
  return (
    <Panel title="Your OpenZeppelin smart account" testid="step-oz-account">
      <p>
        Deploy OpenZeppelin's smart account (OpenZeppelin Contracts for Stellar {OZ!.release}, the multisig example account, unchanged). Its one rule lets your wallet key sign alone. Your Blend loan
        and its PUSD reserve live in it.
      </p>
      {s.accounts.length > 0 && <p className="muted">You already have {s.accounts.length} smart account(s) from this page; this deploys slot {s.slot}.</p>}
      <button className="primary" disabled={busy} onClick={() => void session.deploy()} data-testid="oz-deploy">
        Review: deploy my smart account
      </button>
      <h3 className="pr-sub">Or use one you already have</h3>
      <p className="muted">It needs a rule your wallet signs alone: a Default rule whose only signer is your wallet address (Signer::Delegated), with no policies.</p>
      <div className="field-row">
        <label className="field">
          <span>Smart account address</span>
          <input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="C..." spellCheck={false} autoComplete="off" data-testid="oz-address" />
        </label>
        <button disabled={busy || addr.trim().length === 0} onClick={() => void session.connectOz(addr)} data-testid="oz-connect">
          Use this account
        </button>
      </div>
    </Panel>
  );
}

function OzRules({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const o = s.oz;
  const busy = s.busy !== null;
  const first = o?.poolRule == null;
  const stale = o?.staleRules ?? [];
  const rentShort = ozRulesShort(o);
  const days = o?.rulesLive ? Math.max(0, (o.rulesLive.liveUntil - o.rulesLive.latestLedger) / LEDGERS_PER_DAY) : null;
  return (
    <Panel title="Add Parachute's policy rules" testid="step-oz-rules">
      <p>
        Two context rules on your smart account, each with no signers and Parachute's policy (
        <a className="mono" href={`${EXPLORER}/contract/${OZ!.policy}`} target="_blank" rel="noreferrer">
          {short(OZ!.policy)}
        </a>
        ) as its only check: one for calls to the Blend pool, one for {st.assets.pusd!.code} transfers. The policy approves what a rescue needs and nothing else: a repay of your own debt from your own
        reserve, the pool pulling that repay, and the keeper's fee, each at most once, only in the ledger the guard armed it, for at most the amounts the guard armed.
      </p>
      <ul className="pr-list">
        {stale.map((r) => (
          <li key={r.id} data-testid="oz-rule-stale">
            Old rule {r.id}: points at a replaced Parachute policy ({r.policies.map(short).join(", ")}), removed first
          </li>
        ))}
        <li className={o?.poolRule != null ? "done" : ""} data-testid="oz-rule-pool">
          Blend pool rule: {o?.poolRule != null ? `in (rule ${o.poolRule})` : "not yet"}
        </li>
        <li className={o?.debtRule != null ? "done" : ""} data-testid="oz-rule-debt">
          {st.assets.pusd!.code} rule: {o?.debtRule != null ? `in (rule ${o.debtRule})` : "not yet"}
        </li>
        <li className={o?.rules && !rentShort ? "done" : ""} data-testid="oz-rule-ttl">
          Rent for the rules: {days === null ? "paid once both are in" : rentShort ? `${days.toFixed(1)} days left, too short for the public keepers` : `paid for ${days.toFixed(0)} days; the public keepers extend it from here`}
        </li>
      </ul>
      <p className="muted">
        A transaction holds one call, so this is two transactions, one signature each{stale.length > 0 ? `, after ${stale.length === 1 ? "one" : stale.length} to remove the old ${stale.length === 1 ? "rule" : "rules"}` : ""}, then a third that pays the rules' rent for about 180 days. Each is read back for you as soon as the one before it lands: a new rule's id follows the last one's. The public keepers keep a smart account's rules alive only once they live more than 30 days, and OpenZeppelin's account extends them to 30 days at most, so the third one is what lets the keepers take over.
      </p>
      <button className="primary" disabled={busy || !o || o.ownerRule === null} onClick={() => void session.addRule()} data-testid="oz-add-rules">
        {stale.length > 0 ? `Review: remove old rule ${stale[0].id}` : o?.rules ? "Review: pay the rules' rent" : first ? "Review: add the rules (1 of 2)" : "Review: add the second rule (2 of 2)"}
      </button>
    </Panel>
  );
}

function OzMoveLoan({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const busy = s.busy !== null;
  const m = s.ozMove;
  if (!m) return null;
  const next = ozMoveStep(m);
  return (
    <Panel title="Move my existing loan" testid="step-migrate">
      <WalletLoanLine w={m} />
      {m.ad > 0n && (
        <p data-testid="moved-so-far">
          In your smart account so far: {fmtAmount(m.ac)} XLM collateral, {fmtAmount(m.ad)} PUSD debt.
        </p>
      )}
      <p>
        Two transactions. First your smart account opens the same loan: it supplies your wallet loan's XLM, paid from your wallet's free XLM, and borrows its PUSD debt to your wallet. Then your wallet
        repays its own loan with that PUSD and takes all its XLM back. Each one alone leaves every loan at least as healthy as yours is now, so stopping between them is safe: you would just have two
        loans. (Parachute's migrator moves a loan in one go, but only into a Parachute account.)
      </p>
      {m.problems.map((p) => (
        <p className="warn-line" key={p}>
          This loan cannot be moved as it is: {p}.
        </p>
      ))}
      <div className="row">
        <button className="primary" disabled={busy || m.problems.length > 0} onClick={() => void session.moveNext()} data-testid="move-next">
          {next === "open" ? "Review: transaction 1 of 2" : "Review: transaction 2 of 2"}
        </button>
        {next === "open" && (
          <button disabled={busy} onClick={() => session.skipTheMove()} data-testid="skip-move">
            Open a new loan instead
          </button>
        )}
      </div>
    </Panel>
  );
}

function OzNotes() {
  return (
    <ul>
      <li>
        Your OpenZeppelin smart account checks every call against its context rules. Your wallet signs through its Default rule: each transaction names that rule, and your wallet approves the
        account's check of it, and only that use.
      </li>
      <li>Every action is one transaction from your wallet, so you sign once. Adding the two Parachute rules is two transactions. Before you sign, this page decodes that exact transaction.</li>
      <li>
        Parachute's rules have no signers: a keeper names them, and only the policy decides. It reads the guard's arm, so it approves a rescue only when the guard measures your health factor below
        your trigger. Pause in the policy stops every rescue.
      </li>
      <li>A test key lives in this browser's storage only. The crash drill uses a separate helper key in this tab, never your wallet.</li>
      <li>
        Contracts: pool{" "}
        <a href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
          {short(st.contracts.pool!)}
        </a>
        , guard{" "}
        <a href={`${EXPLORER}/contract/${OZ!.guard}`} target="_blank" rel="noreferrer">
          {short(OZ!.guard)}
        </a>
        , policy{" "}
        <a href={`${EXPLORER}/contract/${OZ!.policy}`} target="_blank" rel="noreferrer">
          {short(OZ!.policy)}
        </a>
        , OpenZeppelin account wasm {OZ!.accountWasm.slice(0, 8)}. XLM is priced by the shared demo oracle, which the crash demo also moves.
      </li>
    </ul>
  );
}

function MoveLoan({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const busy = s.busy !== null;
  const w = s.walletLoan;
  const needEstimate = w !== null && s.account !== null && s.estimate === null && s.moveN === 1 && w.problems.length === 0;
  useEffect(() => {
    if (needEstimate && !busy && !s.error) void session.estimateMove();
  }, [needEstimate, busy, s.error, session]);
  if (!w) return null;
  let total: number | null = null;
  let kind: string | null = null;
  let planError: string | null = null;
  if (w.problems.length === 0) {
    try {
      const plan = planFromState(w, s.moveN);
      total = s.moveN - 1 + plan.length;
      kind = plan[0]!.kind;
    } catch (e) {
      planError = e instanceof Error ? e.message : String(e);
    }
  }
  const moved = s.loan && s.loan.debtPusd > 0n;
  return (
    <Panel title="Move my existing loan" testid="step-migrate">
      <WalletLoanLine w={w} />
      {moved && (
        <p data-testid="moved-so-far">
          In your account so far: {fmtAmount(s.loan!.collateralXlm)} XLM collateral, {fmtAmount(s.loan!.debtPusd)} PUSD debt, HF {fmtHf(s.loan!.hf)}.
        </p>
      )}
      <p>
        The Parachute migrator moves it in a loop: your account supplies the XLM your wallet withdrew and borrows PUSD, and your wallet repays with it. Each transaction runs up to 8 of these steps.
        The plan leaves both loans at about HF 1.01 after each step, Blend refuses any step that would leave either under 1.00001, and the migrator refuses the transaction unless both end at
        1.01 or above. If anything fails, the whole transaction does nothing. The last transaction is your wallet alone collecting the few stroops of collateral the move leaves, so no amount the account approves can change between the moment you sign and the ledger it lands in.
      </p>
      <p className="warn-line" data-testid="between-transactions">
        {BETWEEN_TRANSACTIONS}
      </p>
      {w.problems.map((p) => (
        <p className="warn-line" key={p}>
          This loan cannot be moved as it is: {p}.
        </p>
      ))}
      {planError && <p className="warn-line">{planError}</p>}
      {s.estimate && s.moveN === 1 && (
        <p className="reserve-line" data-testid="move-estimate">
          {s.estimate.text}
        </p>
      )}
      <div className="row">
        <button className="primary" disabled={busy || w.problems.length > 0 || planError !== null || (s.moveN === 1 && !s.estimate && !s.error)} onClick={() => void session.moveNext()} data-testid="move-next">
          {kind === "collect"
            ? `Review: collect the dust (transaction ${s.moveN} of ${total ?? "?"})`
            : kind === "cancel-auction"
              ? `Review: cancel Blend's liquidation auction (transaction ${s.moveN} of ${total ?? "?"})`
              : total === 1
                ? "Review: move my loan"
                : `Review: transaction ${s.moveN} of ${total ?? "?"}`}
        </button>
        {s.moveN === 1 && (
          <button disabled={busy} onClick={() => session.skipTheMove()} data-testid="skip-move">
            Open a new loan instead
          </button>
        )}
      </div>
    </Panel>
  );
}

/** Why the suggested reserve is what it is, in one line (core suggestedReserve). */
function ReserveWhy({ loan, keep }: { loan: Loan; keep: bigint }) {
  const d = defaultSettings(loan.debtPusd);
  return (
    <p className="muted" data-testid="reserve-why">
      {fmtAmount(keep, 0)} PUSD covers the first {RESERVE_RESCUES} rescues if XLM keeps falling: their repay plus fee at the default settings (trigger {HF_TEXT(d.trigger)}, target{" "}
      {HF_TEXT(d.target)}, cap {fmtAmount(d.cap, 0)} PUSD), by the stress test on the next step.
    </p>
  );
}

function Reserve({ s, loan, session }: { s: ProtectState; loan: Loan; session: ProtectSession }) {
  return reserveLow(loan) ? <ReserveAdd s={s} loan={loan} session={session} /> : <ReserveTrim s={s} loan={loan} session={session} />;
}

/** A new loan: the whole borrow sits in the account. Keep what the first rescues need and send the rest to the wallet. */
function ReserveTrim({ s, loan, session }: { s: ProtectState; loan: Loan; session: ProtectSession }) {
  const keep = suggestedReserve(loan);
  const [amount, setAmount] = useState(() => fmtAmount(keep, 0).replace(/,/g, ""));
  const v = parseAmount(amount);
  const to = s.signer?.kind === "passkey" ? "the fee key in this browser" : "your wallet";
  const bad = v === null || v <= 0n ? "Enter an amount of PUSD." : v > loan.reservePusd ? `Your account holds ${fmtAmount(loan.reservePusd)} PUSD.` : null;
  return (
    <Panel title="Choose your PUSD reserve" testid="step-reserve">
      <p>
        Rescues repay your debt from PUSD held in your Parachute account, and the keeper's fee comes out of it too. Your account holds all {fmtAmount(loan.reservePusd)} PUSD you
        borrowed. Keep what the first rescues need and the rest goes to {to}.
      </p>
      <label className="field">
        <span>PUSD to keep in the reserve</span>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" data-testid="reserve-amount" />
      </label>
      <ReserveWhy loan={loan} keep={keep} />
      {bad && <p className="warn-line">{bad}</p>}
      <div className="row">
        <button className="primary" disabled={s.busy !== null || bad !== null} onClick={() => v && void session.trimReserve(v)} data-testid="reserve-trim">
          {v && !bad ? `Review: keep ${fmtAmount(v)}, send ${fmtAmount(loan.reservePusd - v)} PUSD to ${to}` : "Review: keep this reserve"}
        </button>
        <button disabled={s.busy !== null} onClick={() => session.skipTheReserve()} data-testid="skip-reserve">
          Keep all {fmtAmount(loan.reservePusd)} PUSD
        </button>
      </div>
    </Panel>
  );
}

/** A moved loan: its reserve is next to nothing, and the PUSD it borrowed is in the wallet. */
function ReserveAdd({ s, loan, session }: { s: ProtectState; loan: Loan; session: ProtectSession }) {
  const held = loan.ownerPusd ?? 0n;
  const keep = suggestedReserve(loan);
  const suggest = keep < held ? keep : held;
  const [amount, setAmount] = useState(() => fmtAmount(suggest, 0).replace(/,/g, ""));
  const v = parseAmount(amount);
  const bad = v === null || v <= 0n ? "Enter an amount of PUSD." : v > held ? `Your wallet holds ${fmtAmount(held)} PUSD.` : null;
  return (
    <Panel title="Put a PUSD reserve in your account" testid="step-reserve">
      <p>
        Rescues repay your debt from PUSD held in your Parachute account, and the keeper's fee comes out of it too. Your account holds {fmtAmount(loan.reservePusd, 4)} PUSD: the PUSD you borrowed is in your wallet ({fmtAmount(held)}{" "}
        PUSD).
      </p>
      <ReserveWhy loan={loan} keep={keep} />
      <label className="field">
        <span>PUSD to put in the reserve</span>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" data-testid="reserve-amount" />
      </label>
      {bad && <p className="warn-line">{bad}</p>}
      <div className="row">
        <button className="primary" disabled={s.busy !== null || bad !== null} onClick={() => v && void session.reserve(v)} data-testid="reserve">
          Review: put it in the reserve
        </button>
        <button disabled={s.busy !== null} onClick={() => session.skipTheReserve()} data-testid="skip-reserve">
          Skip for now
        </button>
      </div>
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
  const init = props.initial ?? defaultSettings(loan.debtPusd);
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
  const trigger = hfNum(cfg.trigger);
  // The canopy stays open for ten minutes after the newest rescue the guard recorded.
  const lastRescue = s.history[0] ? Date.parse(s.history[0].closedAt) : 0;
  const state: LaneState = loan.auctionOpen || (loan.debtPusd > 0n && hf < 1) ? "ground" : Date.now() - lastRescue < 10 * 60_000 && hf >= trigger ? "canopy" : loan.debtPusd > 0n && hf < trigger ? "falling" : "ready";
  const note = { ground: loan.auctionOpen ? "auction open" : "below 1.00", canopy: "rescued", falling: on ? "below the trigger" : "paused", ready: undefined }[state];
  return (
    <>
      <section className="pr-dash" data-testid="dashboard">
        <div className="pr-dash-head">
          <h2>Your loan</h2>
          <span className={`status ${on ? "on" : "off"}`} data-testid="protection-status">
            {status}
          </span>
        </div>
        <div className="dash-grid">
          <div className="pr-alt">
            <Altimeter
              lanes={[{ name: "Your loan", hf: loan.debtPusd > 0n ? hf : 1e9, state, note }]}
              trigger={trigger}
              target={hfNum(cfg.target)}
              label={`Your loan at health factor ${fmtHf(loan.hf)}, trigger ${fmtHf(cfg.trigger)}, target ${fmtHf(cfg.target)}. ${status}.`}
            />
          </div>
          <div>
            <table className="pr-table">
              <tbody>
                <tr>
                  <th scope="row">Health factor</th>
                  <td className="n" data-testid="hf-value">
                    {fmtHf(loan.hf)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Collateral, XLM</th>
                  <td className="n" data-testid="collateral-value">
                    {fmtAmount(loan.collateralXlm)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Debt, PUSD</th>
                  <td className="n" data-testid="debt-value">
                    {fmtAmount(loan.debtPusd)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Reserve, PUSD</th>
                  <td className="n" data-testid="reserve-value">
                    {fmtAmount(loan.reservePusd)}
                  </td>
                </tr>
              </tbody>
            </table>
            <p className="note">
              Trigger {fmtHf(cfg.trigger)}, target {fmtHf(cfg.target)}, cap {fmtAmount(cfg.cap)} PUSD. XLM ${fmtAmount(loan.market.xlmPrice, 4)}.{" "}
              <a className="mono" href={`${EXPLORER}/contract/${loan.account}`} target="_blank" rel="noreferrer">
                Account {short(loan.account)}
              </a>
            </p>
            {ALERTS_BOT && (
              <p className="alerts">
                <a href={alertsLink(ALERTS_BOT, loan.account)} target="_blank" rel="noreferrer" data-testid="alerts-link">
                  Get alerts on Telegram
                </a>
              </p>
            )}
          </div>
        </div>
        <OracleCheckLine check={s.oracle} />
        <div className="actions">
          {loan.paused ? (
            <button disabled={busy} onClick={() => void session.pause(false)} data-testid="resume">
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
              <span>{s.signer?.kind === "passkey" ? "Withdraw reserve (PUSD to the fee key in this browser)" : "Withdraw reserve (PUSD to your wallet)"}</span>
              <input value={withdraw} onChange={(e) => setWithdraw(e.target.value)} placeholder={fmtAmount(loan.reservePusd).replace(/,/g, "")} data-testid="withdraw-amount" />
            </label>
            {loan.ownerPusd === null ? (
              <button disabled={busy} onClick={() => void session.trustline()} data-testid="trustline">
                {s.signer?.kind === "passkey" ? "Add PUSD to the fee key first" : "Add PUSD to my wallet first"}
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

      <section className="pr-section history" data-testid="history">
        <h2>Rescue history</h2>
        <p className="muted small">{s.historyState === "scanning" ? "Scanning the guard's rescue events..." : "From the guard's rescue events."}</p>
        {s.history.length === 0 ? (
          <p className="muted">No rescues yet. A keeper can rescue this loan only when its health factor is below {fmtHf(cfg.trigger)}{loan.paused ? " and protection is on" : ""}.</p>
        ) : (
          <div className="table-wrap">
          <table className="pr-history">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Rescue</th>
                <th scope="col">Transaction</th>
              </tr>
            </thead>
            <tbody>
            {s.history.map((l) => (
              <tr key={l.hash} data-testid="history-line">
                <td className="t">{new Date(l.closedAt).toLocaleString()}</td>
                <td>
                  HF {fmtHf(l.hfBefore)} to {fmtHf(l.hfAfter)}, {l.repaid !== undefined ? `repaid ${fmtAmount(l.repaid)}` : `amount sent ${fmtAmount(l.sent)}`} PUSD.{" "}
                  {keeperLabel(KEEPERS, l.keeper) ? `Landed by the ${keeperLabel(KEEPERS, l.keeper)} (` : "Keeper "}
                  <a className="mono" href={`${EXPLORER}/account/${l.keeper}`} target="_blank" rel="noreferrer" data-testid="history-keeper">
                    {short(l.keeper)}
                  </a>
                  {keeperLabel(KEEPERS, l.keeper) ? "), which was" : ""}{" "}
                  paid {fmtAmount(l.fee, 4)} PUSD.{l.auctionCancelled ? " It also cancelled a liquidation auction." : ""}
                </td>
                <td>
                  <a className="txlink" href={txUrl(l.hash)} target="_blank" rel="noreferrer">
                    tx {l.hash.slice(0, 8)}
                  </a>
                </td>
              </tr>
            ))}
            </tbody>
          </table>
          </div>
        )}
      </section>

      <section className="pr-section drill" data-testid="drill">
        <h2>Crash drill (testnet)</h2>
        <p>
          Drops XLM on the shared demo oracle until this loan is below its trigger, lets a helper key in this tab rescue it as the keeper, then puts the price back. No wallet signature. Takes
          about a minute.
        </p>
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => void session.drill()} data-testid="drill-run">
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

// ---------- the passkey path ----------

function PasskeyDeploy({ s, session }: { s: ProtectState; session: ProtectSession }) {
  const busy = s.busy !== null;
  return (
    <Panel title="Your passkey smart account" testid="step-oz-account">
      <p>
        Your browser makes a new passkey (Face ID, Touch ID, Windows Hello or a security key), then the page deploys OpenZeppelin's smart account (OpenZeppelin Contracts for Stellar {OZ!.release}, the
        multisig example account, unchanged, wasm {OZ!.accountWasm.slice(0, 8)}) with one rule: your passkey signs alone. Its signer is Signer::External(SDF's WebAuthn verifier{" "}
        <a className="mono" href={`${EXPLORER}/contract/${PASSKEY_KIT.verifier}`} target="_blank" rel="noreferrer">
          {short(PASSKEY_KIT.verifier)}
        </a>
        , your passkey's public key), no policies. The fee key pays for the deploy. Your Blend loan and its PUSD reserve live in the account.
      </p>
      <button className="primary" disabled={busy} onClick={() => void session.deployPasskey()} data-testid="passkey-create">
        Create a passkey and deploy
      </button>
      {s.passkeyStored && (
        <>
          <h3 className="pr-sub">Or sign in to the one you have</h3>
          <p className="muted">This browser keeps a passkey account from an earlier visit. Your passkey prompts once to show the account is yours.</p>
          <button disabled={busy} onClick={() => void session.signInWithPasskey()} data-testid="passkey-sign-in">
            Sign in with my passkey
          </button>
        </>
      )}
      <p className="muted">
        The page finds the account again in this browser (the kit keeps your passkey's id and the account address in its storage here), and the account's address follows from this tab's fee key and
        your passkey. On another device, this testnet page cannot find it yet.
      </p>
    </Panel>
  );
}

function PasskeyNotes() {
  return (
    <ul data-testid="passkey-notes">
      <li>
        Your smart account's one signer is your passkey: Signer::External(the WebAuthn verifier, your passkey's public key). The passkey signs every change to the account, the rules, the loan, the
        registration and pause or resume, each time after this page has decoded that exact transaction for you. Your browser asks for Face ID, Touch ID or Windows Hello as it signs.
      </li>
      <li>
        Fees: a key this page keeps in your browser, funded by friendbot, sends each transaction and pays its fee. It is no signer on your account and cannot move anything in it. OpenZeppelin
        Relayer (Channels), which the kit uses for fee sponsoring, is not used: SDF's testnet relayer proxy sponsors only the kit's own account builds and an account's calls on itself, not
        pool.submit or guard.register, and the rules' rent is an ExtendFootprintTTL, which Channels cannot carry.
      </li>
      <li>
        Parachute's rules have no signers: a keeper names them, and only the policy decides, so a keeper rescues this account without your passkey, exactly as it rescues any OpenZeppelin smart
        account. Pause in the policy stops every rescue.
      </li>
      <li>
        Built on{" "}
        <a href={PASSKEY_KIT.release} target="_blank" rel="noreferrer">
          SDF's Smart Account Kit {PASSKEY_KIT.version}
        </a>
        . {PASSKEY_KIT.audit} Testnet only.
      </li>
      <li>
        Contracts: pool{" "}
        <a href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
          {short(st.contracts.pool!)}
        </a>
        , guard{" "}
        <a href={`${EXPLORER}/contract/${OZ!.guard}`} target="_blank" rel="noreferrer">
          {short(OZ!.guard)}
        </a>
        , policy{" "}
        <a href={`${EXPLORER}/contract/${OZ!.policy}`} target="_blank" rel="noreferrer">
          {short(OZ!.policy)}
        </a>
        , WebAuthn verifier{" "}
        <a href={`${EXPLORER}/contract/${PASSKEY_KIT.verifier}`} target="_blank" rel="noreferrer">
          {short(PASSKEY_KIT.verifier)}
        </a>
        , OpenZeppelin account wasm {OZ!.accountWasm.slice(0, 8)}. XLM is priced by the shared demo oracle, which the crash demo also moves.
      </li>
    </ul>
  );
}

/** True when the pending plan has an entry for the account, which the passkey signs (session.ts needsPasskey). */
function needsPasskey(plan: { build: { kind: string; custom?: Record<string, unknown> } }, account: string | null): boolean {
  return !!account && plan.build.kind === "soroban" && !!plan.build.custom?.[account];
}

function passkeyLine(plan: { build: { kind: string; custom?: Record<string, unknown> } }, account: string | null): string {
  return needsPasskey(plan, account)
    ? "When you press sign, your passkey signs your smart account's authorization above (your browser asks for Face ID, Touch ID or Windows Hello), the page checks it signed this same call, and this tab's fee key sends the transaction and pays the fee."
    : "Nothing here needs your passkey: this tab's fee key signs and sends it, and pays the fee.";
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
        <p className="muted" data-testid="rb-signers">
          {signer.kind === "wallet"
            ? `${signer.label} will show this transaction too. One signature covers all of it.`
            : signer.kind === "passkey"
              ? passkeyLine(p.plan, s.account)
              : "The test key in this browser signs it. One signature covers all of it."}
        </p>
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => void session.confirm()} data-testid="sign">
            {signer.kind === "wallet" ? `Sign with ${signer.label}` : signer.kind === "passkey" ? (needsPasskey(p.plan, s.account) ? "Sign with my passkey" : "Send with the fee key") : "Sign with the test key"}
          </button>
          <button disabled={busy} onClick={() => session.cancel()} data-testid="cancel">
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
