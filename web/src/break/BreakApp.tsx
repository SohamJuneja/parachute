// /break/: "Try to break it". Attacks on the live testnet contracts: twelve on
// Parachute accounts (1 to 8) and twelve on OpenZeppelin smart accounts protected
// through the Parachute policy (9 to 13).
// Each button builds the attacker's transaction (packages/core/src/attacks.ts),
// simulates it, and shows the refusal with its decoded error, one sentence on
// why, and the contract test that proves it. Nothing is signed or submitted;
// the only transaction is friendbot funding the throwaway attacker key.

import {
  ATTACKS,
  type AttackInfo,
  type AttackResult,
  Breaker,
  type BreakTargets,
  type Chain,
  describeError,
  expectText,
  makeChain,
  mergeDeployment,
  refText,
  refUrl,
  type StaticDeployment,
  type TestRef,
} from "@parachute/core";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { Fragment, useMemo, useRef, useState } from "react";
import deploymentJson from "../../../deployments/testnet.json";
import targetsJson from "../../../deployments/break-targets.json";

const st = mergeDeployment(deploymentJson as StaticDeployment);
const targets = targetsJson as BreakTargets;
const EXPLORER = "https://stellar.expert/explorer/testnet";
const BASE = import.meta.env.BASE_URL;

type Entry = { state: "running" } | { state: "done"; r: AttackResult } | { state: "error"; text: string };

const short = (a: string): string => `${a.slice(0, 4)}...${a.slice(-4)}`;

function Ref({ r }: { r: TestRef }) {
  return (
    <a className="mono ref" href={refUrl(r)} target="_blank" rel="noreferrer">
      {refText(r)}
    </a>
  );
}

export function BreakApp() {
  const [attacker, setAttacker] = useState<string | null>(null);
  const [funding, setFunding] = useState(false);
  const [runningAll, setRunningAll] = useState(false);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [error, setError] = useState<string | null>(null);
  const chain = useMemo<Chain>(
    () =>
      makeChain({
        rpcUrl: st.network.rpc,
        passphrase: Networks.TESTNET,
        explorer: EXPLORER,
        log: (m) => console.info(`[break] ${m}`),
        print: (m) => console.info(`[break] ${m}`),
        warn: (m) => console.info(`[break] retrying: ${m}`),
      }),
    [],
  );
  const breaker = useRef<Breaker | null>(null);

  const makeAttacker = async () => {
    setFunding(true);
    setError(null);
    try {
      const kp = Keypair.random();
      await chain.server.fundAddress(kp.publicKey());
      breaker.current = new Breaker(chain, st, targets, kp.publicKey());
      setAttacker(kp.publicKey());
    } catch (e) {
      setError(`Could not make the attacker key: ${describeError(e)}`);
    } finally {
      setFunding(false);
    }
  };

  const runOne = async (id: string) => {
    const b = breaker.current;
    if (!b) return;
    setEntries((m) => ({ ...m, [id]: { state: "running" } }));
    try {
      const r = await b.run(id);
      setEntries((m) => ({ ...m, [id]: { state: "done", r } }));
    } catch (e) {
      setEntries((m) => ({ ...m, [id]: { state: "error", text: describeError(e, b.namer) } }));
    }
  };

  const runAll = async () => {
    setRunningAll(true);
    try {
      for (const a of ATTACKS) await runOne(a.id);
    } finally {
      setRunningAll(false);
    }
  };

  const done = Object.values(entries).filter((e) => e.state === "done");
  const refused = done.filter((e) => e.state === "done" && e.r.ok).length;
  const anyRunning = runningAll || Object.values(entries).some((e) => e.state === "running");

  return (
    <div className="app brk">
      <header className="masthead">
        <a className="wordmark" href={BASE}>
          Parachute
        </a>
        <nav aria-label="Pages">
          <a href={BASE}>The crash demo</a>
          <a href={`${BASE}protect/`}>Protect a loan</a>
          <a href="https://github.com/SohamJuneja/parachute" target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
      </header>

      <main>
        <section className="brk-intro">
          <h1>Try to break it</h1>
          <p className="lead">
            {ATTACKS.length} ways an attacker would try to misuse a protected loan, each one built as a real transaction against the deployed testnet contracts: twelve on
            Parachute accounts and twelve on OpenZeppelin smart accounts protected through the Parachute policy.
          </p>
          <p className="honest" data-testid="honest">
            These are simulations against the live contracts, so nothing is spent and every refusal is what the chain would return.
          </p>
        </section>

        <section className="brk-setup" data-testid="attacker-panel">
          <h2>The attacker and the targets</h2>
          <p>
            The attacker is a throwaway key made in this tab and funded by friendbot. It is the source of every transaction below and holds no rights over the targets. Each attack is
            simulated through the public testnet RPC; nothing is signed and nothing is sent.
          </p>
          <div className="table-wrap">
            <table className="brk-targets">
              <tbody>
                <tr>
                  <th scope="row">Healthy target</th>
                  <td>
                    <a className="mono" href={`${EXPLORER}/contract/${targets.healthy.account}`} target="_blank" rel="noreferrer">
                      {short(targets.healthy.account)}
                    </a>
                  </td>
                  <td>HF about 4.3, trigger {targets.healthy.trigger.replace(/0+$/, "")}, not paused</td>
                </tr>
                <tr>
                  <th scope="row">Paused target</th>
                  <td>
                    <a className="mono" href={`${EXPLORER}/contract/${targets.paused.account}`} target="_blank" rel="noreferrer">
                      {short(targets.paused.account)}
                    </a>
                  </td>
                  <td>HF about 1.43, under its {targets.paused.trigger.replace(/0+$/, "")} trigger, rescues paused by its owner</td>
                </tr>
                {targets.oz && (
                  <>
                    <tr>
                      <th scope="row">OpenZeppelin target</th>
                      <td>
                        <a className="mono" href={`${EXPLORER}/contract/${targets.oz.healthy.account}`} target="_blank" rel="noreferrer">
                          {short(targets.oz.healthy.account)}
                        </a>
                      </td>
                      <td>An OpenZeppelin smart account with the two Parachute rules, HF about 4.3, not paused</td>
                    </tr>
                    <tr>
                      <th scope="row">Paused OpenZeppelin target</th>
                      <td>
                        <a className="mono" href={`${EXPLORER}/contract/${targets.oz.paused.account}`} target="_blank" rel="noreferrer">
                          {short(targets.oz.paused.account)}
                        </a>
                      </td>
                      <td>HF about 1.43, under its {targets.oz.paused.trigger.replace(/0+$/, "")} trigger, rescues paused by its owner in the policy</td>
                    </tr>
                    <tr>
                      <th scope="row">Parachute policy</th>
                      <td>
                        <a className="mono" href={`${EXPLORER}/contract/${targets.oz.policy}`} target="_blank" rel="noreferrer">
                          {short(targets.oz.policy)}
                        </a>
                      </td>
                      <td>Approves for an OpenZeppelin account what the rescue delegate approves for ours</td>
                    </tr>
                  </>
                )}
                <tr>
                  <th scope="row">Guard</th>
                  <td>
                    <a className="mono" href={`${EXPLORER}/contract/${st.contracts.guard}`} target="_blank" rel="noreferrer">
                      {short(st.contracts.guard!)}
                    </a>
                  </td>
                  <td>Measures health and sizes every rescue</td>
                </tr>
                <tr>
                  <th scope="row">Rescue delegate</th>
                  <td>
                    <a className="mono" href={`${EXPLORER}/contract/${st.contracts.rescue_delegate}`} target="_blank" rel="noreferrer">
                      {short(st.contracts.rescue_delegate!)}
                    </a>
                  </td>
                  <td>Approves the one repay the guard asked for</td>
                </tr>
                <tr>
                  <th scope="row">Blend pool</th>
                  <td>
                    <a className="mono" href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
                      {short(st.contracts.pool!)}
                    </a>
                  </td>
                  <td>Where the loans live</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className="row">
            {attacker ? (
              <span className="chip" data-testid="attacker">
                Attacker{" "}
                <a className="mono" href={`${EXPLORER}/account/${attacker}`} target="_blank" rel="noreferrer">
                  {short(attacker)}
                </a>
              </span>
            ) : (
              <button className="btn cord" disabled={funding} onClick={() => void makeAttacker()} data-testid="make-attacker">
                {funding ? "Asking friendbot..." : "Make an attacker key"}
              </button>
            )}
            <button className={attacker ? "btn cord" : "btn"} disabled={!attacker || anyRunning} onClick={() => void runAll()} data-testid="run-all">
              {runningAll ? "Running..." : `Run all ${ATTACKS.length} attacks`}
            </button>
          </div>
          {done.length > 0 && (
            <p className="tally" data-testid="tally">
              <strong>
                {refused} of {done.length}
              </strong>{" "}
              refused with the expected error shown by the chain
            </p>
          )}
          {error && (
            <p className="brk-error" role="alert">
              {error}
            </p>
          )}
        </section>

        <section className="brk-log">
          <h2>Test log</h2>
          <p className="muted">Open an attack to see the transaction, everything the chain returned, and the contract test that proves the refusal.</p>
          <div className="table-wrap">
            <table className="brk-table">
              <thead>
                <tr>
                  <th scope="col">Attack</th>
                  <th scope="col">What the chain said</th>
                  <th scope="col">Result</th>
                  <th scope="col">
                    <span className="visually-hidden">Run it</span>
                  </th>
                </tr>
              </thead>
              {ATTACKS.map((a, i) => (
                <Fragment key={a.id}>
                  {a.target.startsWith("oz") && !ATTACKS[i - 1]?.target.startsWith("oz") && (
                    <tbody className="brk-section">
                      <tr>
                        <th scope="rowgroup" colSpan={4}>
                          OpenZeppelin smart accounts, through the Parachute policy
                        </th>
                      </tr>
                    </tbody>
                  )}
                  <Attack a={a} e={entries[a.id]} canRun={attacker !== null && !runningAll && entries[a.id]?.state !== "running"} onRun={() => void runOne(a.id)} />
                </Fragment>
              ))}
            </table>
          </div>
        </section>

        <section className="brk-notes">
          <h2>How to read the results</h2>
          <p>
            For a refusal inside an account&apos;s authorization the chain itself returns only Error(Auth, InvalidAction). The specific reason is read from the simulation&apos;s
            diagnostic events (the contract that raised it and its code) and shown under &quot;Chain said&quot;. The count above includes only attacks whose events carry the
            expected error from the expected contract.
          </p>
          <p>
            One limit of a live chain: the rescue delegate honours an arm only in the ledger of the guard&apos;s own rescue, and only the guard can arm it. A simulation runs at
            the newest ledger the public RPC has, which is the rescue&apos;s own ledger only just after that rescue lands. The delegate checks a call&apos;s shape before it reads the
            arm, so a submit that pays out to someone else (4a) or a call that is neither pool.submit nor the fee transfer (8b) is refused first. Every other call through the delegate
            meets the arm check: NotArmed (201) with no arm, ArmStale (202) for an arm from an earlier ledger, and for the replay (6b) in the rescue&apos;s own ledger ArmConsumed (203),
            because that rescue already used the arm. Where a test proves a further wall behind that one, it is shown as the next wall.
          </p>
          <p>
            An OpenZeppelin smart account checks its own rules first: each call must name a rule that covers that call&apos;s contract, and every signer named must be one of
            that rule&apos;s. Those refusals (SmartAccountError) come from the account itself, before the Parachute policy is asked (9 to 11). A call the Parachute rules do cover
            goes to the policy, which reads the guard&apos;s arm before anything else, as the rescue delegate does: NotArmed (702), ArmStale (703) or, in the rescue&apos;s own ledger,
            RepayUsed (711). The owner&apos;s pause is checked even before the arm, so a rescue of the paused account, which the guard does arm, meets Paused (722).
          </p>
        </section>
      </main>
    </div>
  );
}

function Attack({ a, e, canRun, onRun }: { a: AttackInfo; e: Entry | undefined; canRun: boolean; onRun: () => void }) {
  const [open, setOpen] = useState(false);
  const r = e?.state === "done" ? e.r : null;
  const outcome = r ? (r.ok ? "ok" : "unexpected") : e?.state === "error" ? "unexpected" : "";
  const detailsId = `details-row-${a.id}`;
  return (
    <tbody
      className={`attack ${outcome}${open ? " open" : ""}`}
      data-testid={r || e?.state === "error" ? `result-${a.id}` : `attack-${a.id}`}
      data-ok={r ? String(r.ok) : e?.state === "error" ? "false" : undefined}
    >
      <tr className="brk-row">
        <th scope="row">
          <button className="brk-toggle" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)} data-testid={`details-${a.id}`}>
            <span className="id">{a.id}</span>
            <span className="title">{a.title}</span>
          </button>
        </th>
        <td className="said">
          {r ? (
            <span className="mono" data-testid={`got-${a.id}`}>
              {r.headline.error}
            </span>
          ) : e?.state === "running" ? (
            <span className="muted">Simulating...</span>
          ) : e?.state === "error" ? (
            <span>Could not run: {e.text}</span>
          ) : (
            <span className="muted">Not run yet</span>
          )}
        </td>
        <td className="verdict">
          {r && (
            <span className="brk-tag" data-testid={`tag-${a.id}`}>
              {r.headline.tag}
            </span>
          )}
        </td>
        <td className="run">
          <button className="btn small" disabled={!canRun} onClick={onRun} data-testid={`try-${a.id}`}>
            {e?.state === "running" ? "Simulating..." : r ? "Try again" : "Try it"}
          </button>
        </td>
      </tr>
      <tr className="brk-details" id={detailsId} hidden={!open}>
        <td colSpan={4}>
          <p className="attempt">{a.attempt}</p>
          {r ? (
            <>
              {/* The why sentence explains the expected refusal, so it is shown only when the chain showed that refusal. */}
              {r.ok ? (
                <p className="brk-why" data-testid={`why-${a.id}`}>
                  {r.why}
                </p>
              ) : r.unshown ? (
                <p className="brk-why" data-testid={`why-${a.id}`}>
                  {r.unshown}
                </p>
              ) : null}
              <dl>
                <dt>Simulated</dt>
                <dd className="mono">{r.call}</dd>
                <dt>Auth</dt>
                <dd>{r.auth}</dd>
                <dt>Chain said</dt>
                <dd>
                  <span className="mono">{r.outcome.raw}</span>
                  <br />
                  <span data-testid={`events-${a.id}`}>{r.events}</span>
                </dd>
                <dt>Expected</dt>
                <dd>
                  <span className="mono" data-testid={`expected-${a.id}`}>
                    {expectText(r.expected)}
                  </span>
                  {r.expected.kind === "host" ? ", naming the account's owner as unauthorized" : `, from the ${r.expectedFrom.role}`}, proven by <Ref r={r.ref} />
                  {a.also?.map((x) => (
                    <span key={refText(x)}>
                      {" and "}
                      <Ref r={x} />
                    </span>
                  ))}
                </dd>
                {a.next && (
                  <>
                    <dt>Next wall</dt>
                    <dd>
                      <span className="mono">{expectText(a.next.expect)}</span>, proven by <Ref r={a.next.ref} />. {a.next.text}
                    </dd>
                  </>
                )}
              </dl>
            </>
          ) : (
            <p className="muted">Run it to see what the chain returns and the test that proves it.</p>
          )}
        </td>
      </tr>
    </tbody>
  );
}
