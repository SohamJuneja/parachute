// /break/: "Try to break it". Twelve attacks on the live testnet contracts.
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
import { useMemo, useRef, useState } from "react";
import deploymentJson from "../../../deployments/testnet.json";
import targetsJson from "../../../deployments/break-targets.json";

const st = mergeDeployment(deploymentJson as StaticDeployment);
const targets = targetsJson as BreakTargets;
const EXPLORER = "https://stellar.expert/explorer/testnet";
const BASE = import.meta.env.BASE_URL;

type Entry = { state: "running" } | { state: "done"; r: AttackResult } | { state: "error"; text: string };

const GROUPS: { n: number; title: string }[] = [
  { n: 1, title: "Rescue while HF is above the trigger" },
  { n: 2, title: "A fee above the curve" },
  { n: 3, title: "Repay more than needed (over 1%)" },
  { n: 4, title: "Send the repay or the fee somewhere else" },
  { n: 5, title: "Smuggle a Borrow or WithdrawCollateral into the submit" },
  { n: 6, title: "Use the delegate without arming it, and replay a used arm" },
  { n: 7, title: "Rescue a paused account" },
  { n: 8, title: "Call the account directly without the owner" },
];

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
    <div className="page protect break">
      <header className="top">
        <div>
          <h1>
            Parachute <span className="muted">/ try to break it</span>
          </h1>
          <p className="tagline">
            Twelve ways an attacker would try to misuse a protected loan, each one built as a real transaction against the deployed testnet contracts.
          </p>
          <p className="honest" data-testid="honest">
            These are simulations against the live contracts, so nothing is spent and every refusal is what the chain would return.
          </p>
        </div>
        <div className="controls">
          <a className="back" href={BASE}>
            Back to the crash demo
          </a>
          <a className="back" href={`${BASE}protect/`}>
            Protect a loan of your own
          </a>
        </div>
      </header>

      <main className="protect-main">
        <section className="panel" data-testid="attacker-panel">
          <header>
            <h2>The attacker and the targets</h2>
          </header>
          <p>
            The attacker is a throwaway key made in this tab and funded by friendbot. It is the source of every transaction below and holds no rights over the targets. Each attack is
            simulated through the public testnet RPC; nothing is signed and nothing is sent.
          </p>
          <ul className="targets">
            <li>
              <span className="muted">Healthy target:</span>{" "}
              <a className="mono" href={`${EXPLORER}/contract/${targets.healthy.account}`} target="_blank" rel="noreferrer">
                {short(targets.healthy.account)}
              </a>{" "}
              <span className="muted">HF about 4.3, trigger {targets.healthy.trigger.replace(/0+$/, "")}, not paused</span>
            </li>
            <li>
              <span className="muted">Paused target:</span>{" "}
              <a className="mono" href={`${EXPLORER}/contract/${targets.paused.account}`} target="_blank" rel="noreferrer">
                {short(targets.paused.account)}
              </a>{" "}
              <span className="muted">HF about 1.43, under its {targets.paused.trigger.replace(/0+$/, "")} trigger, rescues paused by its owner</span>
            </li>
            <li>
              <span className="muted">Contracts:</span>{" "}
              <a className="mono" href={`${EXPLORER}/contract/${st.contracts.guard}`} target="_blank" rel="noreferrer">
                guard {short(st.contracts.guard!)}
              </a>
              {", "}
              <a className="mono" href={`${EXPLORER}/contract/${st.contracts.rescue_delegate}`} target="_blank" rel="noreferrer">
                rescue delegate {short(st.contracts.rescue_delegate!)}
              </a>
              {", "}
              <a className="mono" href={`${EXPLORER}/contract/${st.contracts.pool}`} target="_blank" rel="noreferrer">
                Blend pool {short(st.contracts.pool!)}
              </a>
            </li>
          </ul>
          <div className="row">
            {attacker ? (
              <span className="chip" data-testid="attacker">
                Attacker{" "}
                <a className="mono" href={`${EXPLORER}/account/${attacker}`} target="_blank" rel="noreferrer">
                  {short(attacker)}
                </a>
              </span>
            ) : (
              <button className="primary" disabled={funding} onClick={() => void makeAttacker()} data-testid="make-attacker">
                {funding ? "Asking friendbot..." : "Make an attacker key"}
              </button>
            )}
            <button className={attacker ? "primary" : ""} disabled={!attacker || anyRunning} onClick={() => void runAll()} data-testid="run-all">
              {runningAll ? "Running..." : `Run all ${ATTACKS.length} attacks`}
            </button>
            {done.length > 0 && (
              <span className="tally" data-testid="tally">
                {refused} of {done.length} refused with the expected error shown by the chain
              </span>
            )}
          </div>
          {error && (
            <p className="bad" role="alert">
              {error}
            </p>
          )}
          <p className="note muted">
            One limit of a live chain: the rescue delegate holds an arm only for the ledger of the guard&apos;s own rescue, and a simulation always runs in a later ledger. The delegate
            checks a call&apos;s shape before it reads the arm, so a submit that pays out to someone else (4a) or a call that is neither pool.submit nor the fee transfer (8b) is refused
            first. Every other call through the delegate meets NotArmed (201) or ArmStale (202). Where a test proves a further wall behind that one, it is shown as the next wall.
          </p>
          <p className="note muted">
            For a refusal inside an account&apos;s authorization the chain itself returns only Error(Auth, InvalidAction). The specific reason is read from the simulation&apos;s
            diagnostic events (the contract that raised it and its code) and shown under &quot;Chain said&quot;. The count above includes only attacks whose events carry the
            expected error from the expected contract.
          </p>
        </section>

        {GROUPS.map((g) => (
          <section className="panel group" key={g.n} data-testid={`group-${g.n}`}>
            <header>
              <h2>
                <span className="num">{g.n}</span> {g.title}
              </h2>
            </header>
            {ATTACKS.filter((a) => a.group === g.n).map((a) => (
              <Attack key={a.id} a={a} solo={ATTACKS.filter((x) => x.group === g.n).length === 1} e={entries[a.id]} canRun={attacker !== null && !runningAll && entries[a.id]?.state !== "running"} onRun={() => void runOne(a.id)} />
            ))}
          </section>
        ))}
      </main>
    </div>
  );
}

function Attack({ a, solo, e, canRun, onRun }: { a: AttackInfo; solo: boolean; e: Entry | undefined; canRun: boolean; onRun: () => void }) {
  const r = e?.state === "done" ? e.r : null;
  return (
    <article className="attack" data-testid={`attack-${a.id}`}>
      <div className="attack-head">
        <div>
          {!solo && (
            <h3>
              <span className="mono id">{a.id}</span> {a.title}
            </h3>
          )}
          <p className="attempt">{a.attempt}</p>
        </div>
        <button disabled={!canRun} onClick={onRun} data-testid={`try-${a.id}`}>
          {e?.state === "running" ? "Simulating..." : r ? "Try again" : "Try it"}
        </button>
      </div>
      {e?.state === "error" && (
        <p className="bad" data-testid={`result-${a.id}`} data-ok="false">
          Could not run: {e.text}
        </p>
      )}
      {r && (
        <div className={`brk-result ${r.ok ? "ok" : "unexpected"}`} data-testid={`result-${a.id}`} data-ok={String(r.ok)}>
          <p className="verdict">
            <span className="brk-tag" data-testid={`tag-${a.id}`}>
              {r.headline.tag}
            </span>{" "}
            <span className="mono" data-testid={`got-${a.id}`}>
              {r.headline.error}
            </span>
          </p>
          <p className="brk-why">
            {r.why}
            {r.unshown && <> {r.unshown}</>}
          </p>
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
        </div>
      )}
    </article>
  );
}
