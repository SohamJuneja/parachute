// End-to-end check of /protect's OpenZeppelin smart-account path against testnet with the test key,
// in the local Chrome.
//
//   npm run build -w web && npm run e2e:oz -w web
//
// Drives it the way a visitor would, reading back every transaction before signing it:
//   "I use an OpenZeppelin smart account" -> test key -> a smart account it does not own is
//   refused -> deploy the OZ account -> friendbot funds it -> a rule for the replaced policy is
//   planted from node and the page removes it first -> add Parachute's two policy rules
//   (two transactions, the second read back once the first lands) -> pay the rules' rent (an
//   ExtendFootprintTTL; node checks they then live more than 30 days) -> supply + borrow (through the
//   wallet's rule) -> set protection -> pause through the policy -> crash drill (the rescue must be
//   refused with PolicyError::Paused 722) -> resume -> crash drill (a rescue must land, approved by
//   the policy alone, and show in the history with its tx link).
// The crash drill takes the shared demo oracle's lock (core crashDrill) and may wait for another
// visitor's run first.
//
// Saves a screenshot (E2E_SCREENSHOT, default docs/screenshot-protect-oz.png) and the full report
// (E2E_REPORT). Exits non-zero on any failed step or console error. E2E_PORT, CHROME_PATH as in
// run.mjs. E2E_WIDTH=390 runs it at phone width and also fails on sideways overflow.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";
import { overflowReport } from "./overflow.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.E2E_PORT ?? 4176);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-protect-oz.png");
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
const STEP_TIMEOUT = 3 * 60_000;
const DRILL_TIMEOUT = 10 * 60_000;
/** A smart account the test key does not own (the OZ spike's, branch spike/oz-account): the page must refuse it. */
const FOREIGN_OZ = "CB4RKVXOKDJWTNVOR2SYCP24X7NNSBLQHJ4T5FM33VYX6SUWTYQ5VG6J";
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"));
const POLICY = deployment.contracts.oz_policy;
if (!POLICY) throw new Error("deployments/testnet.json has no contracts.oz_policy (npm run deploy:oz-policy)");
/** The demo guard pair's policy before the redeploy in c3b1ea9: accounts made on it carry its rules, which the page must remove. */
const OLD_POLICY = "CCGHG5XBXUMRRSNSC3R5B3HHQBVL4LPU2CWRLSYP4IJZH23FVZIBZQ5S";
const core = await import("../../packages/core/src/index.ts");
const { Keypair, Networks } = await import("@stellar/stellar-sdk");

/**
 * Adds a "parachute pool" rule that names the replaced policy to the test key's
 * account, from node, as an account made before the redeploy would have it.
 * Returns false when the old policy is gone from the chain (then the step is skipped).
 */
const nodeChain = () => core.makeChain({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.TESTNET, explorer: "https://stellar.expert/explorer/testnet", print: () => undefined, log: () => undefined });

async function plantStaleRule(secret) {
  const st = core.mergeDeployment(deployment);
  const chain = nodeChain();
  if (!(await core.contractExists(chain, OLD_POLICY))) return false;
  const kp = Keypair.fromSecret(secret);
  // The page deploys a fresh key's first account at slot 0.
  const account = core.ozAccountId(chain, kp.publicKey(), 0);
  const old = { ...core.ozPolicy(st), policy: OLD_POLICY };
  const plan = core.ozRulePlan(st, old, kp.publicKey(), account, 0, "pool", 1, 2, chain.passphrase);
  const tx = await core.prepareOp(chain, kp.publicKey(), plan.build.op, plan.title, core.planOpts(plan.build));
  tx.sign(kp);
  const sent = await core.sendAndPoll(chain, tx, plan.title);
  return core.txLink(chain, sent.hash);
}

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = (process.env.E2E_URL ?? server.resolvedUrls.local[0]).replace(/\/$/, "");
const url = `${base}/protect/`;
console.log(server ? `serving ${url}` : `testing deployed site ${url}`);

const profile = mkdtempSync(join(tmpdir(), `parachute-oz-e2e-${PORT}-`));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  protocolTimeout: DRILL_TIMEOUT + 60_000,
  defaultViewport: WIDTH ? { width: WIDTH, height: 844, isMobile: true, hasTouch: true } : { width: 1366, height: 900 },
});
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
const report = { url, width: WIDTH ?? 1366, steps: [], log: [], consoleErrors: [], history: [], overflow: [] };
let failed = false;

const page = await browser.newPage();
page.on("console", (m) => {
  if (m.type() === "error") report.consoleErrors.push(m.text());
});
page.on("pageerror", (e) => report.consoleErrors.push(`pageerror: ${e.message}`));

const stage = () => page.evaluate(() => document.body.dataset.stage);
const errorText = () => page.$eval('[data-testid="error"]', (el) => el.textContent).catch(() => null);
const text = (testid) => page.$eval(`[data-testid="${testid}"]`, (el) => el.textContent ?? "");

async function until(what, pred, timeout = STEP_TIMEOUT, arg = null, allowError = false) {
  const end = Date.now() + timeout;
  for (;;) {
    const err = allowError ? null : await errorText();
    const busy = await page.evaluate(() => document.body.dataset.busy === "true");
    if (err && !busy) throw new Error(`${what}: the page reports: ${err}`);
    if (!busy && (await page.evaluate(pred, arg))) return;
    if (Date.now() > end) throw new Error(`${what}: timed out after ${timeout / 1000} s (stage ${await stage()})`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function setInput(testid, value) {
  const sel = `[data-testid="${testid}"]`;
  await page.waitForSelector(sel);
  await page.$eval(sel, (el) => el.select());
  await page.type(sel, String(value));
}

const txLinks = () => page.$$eval('[data-testid="log"] li a.txlink', (as) => as.length);

/** The readback that is open now: checks it, signs, waits for its "<title>: done." log line. */
async function signOpen(name, expect, s0 = Date.now()) {
  await until(`${name}: readback`, () => !!document.querySelector('[data-testid="readback"]'));
  const readback = await page.$eval('[data-testid="readback"]', (el) => el.innerText);
  for (const e of expect) if (!readback.includes(e)) throw new Error(`${name}: readback lacks "${e}":\n${readback}`);
  const title = await page.$eval("#rb-title", (el) => el.textContent ?? "");
  const n = await txLinks();
  await page.click('[data-testid="sign"]');
  await page.waitForFunction(
    (t, k) => [...document.querySelectorAll('[data-testid="log"] li')].slice(0).some((li) => li.querySelector(".text")?.textContent === `${t}: done.`) && document.querySelectorAll('[data-testid="log"] li a.txlink').length > k,
    { timeout: STEP_TIMEOUT, polling: 500 },
    title,
    n,
  );
  const tx = await page.$$eval('[data-testid="log"] li', (lis, t) => lis.filter((li) => li.querySelector(".text")?.textContent === `${t}: done.`).at(-1)?.querySelector("a.txlink")?.getAttribute("href") ?? null, title);
  report.steps.push({ step: name, seconds: (Date.now() - s0) / 1000, tx, readback });
  await checkWidth(name);
  console.log(`[${secs()}] ${name}: ${tx}`);
  return tx;
}

/** Clicks an action, then signOpen; waits until nothing is busy. */
async function signed(name, testid, expect = []) {
  const s0 = Date.now();
  await page.click(`[data-testid="${testid}"]`);
  const tx = await signOpen(name, expect, s0);
  await until(`${name}: settled`, () => document.body.dataset.busy === "false");
  return tx;
}

async function drill(name, expectLine) {
  const s0 = Date.now();
  const before = (await page.$$('[data-testid="log"] li')).length;
  await page.click('[data-testid="drill-run"]');
  await page.waitForFunction(() => document.body.dataset.busy === "true", { timeout: 10_000 });
  await until(`${name}`, () => document.body.dataset.busy === "false", DRILL_TIMEOUT);
  const lines = await page.$$eval('[data-testid="log"] li', (lis, k) => lis.slice(k).map((li) => ({ text: li.querySelector(".text")?.textContent ?? "", tx: li.querySelector("a.txlink")?.getAttribute("href") ?? null })), before);
  const hit = lines.find((l) => expectLine.test(l.text));
  if (!hit) throw new Error(`${name}: expected a log line matching ${expectLine}, got:\n${lines.map((l) => l.text).join("\n")}`);
  report.steps.push({ step: name, seconds: (Date.now() - s0) / 1000, tx: hit.tx, lines });
  await checkWidth(name);
  console.log(`[${secs()}] ${name}: ${hit.text}${hit.tx ? ` ${hit.tx}` : ""}`);
  return hit;
}

async function checkWidth(where) {
  if (!WIDTH) return;
  const r = await overflowReport(page);
  if (r.scrollWidth > WIDTH || r.offenders.length) {
    report.overflow.push({ where, scrollWidth: r.scrollWidth, offenders: r.offenders });
    console.log(`[${secs()}] OVERFLOW at ${WIDTH} px after ${where}: page ${r.scrollWidth} px wide\n  ${r.offenders.join("\n  ")}`);
  }
}

try {
  await page.goto(url, { waitUntil: "networkidle0" });

  // ---------- the OZ path ----------
  await page.click('[data-testid="kind-oz"]');
  await page.click('[data-testid="use-test-key"]');
  await until("test key", () => document.body.dataset.stage === "deploy" && !!document.querySelector('[data-testid="step-oz-account"]'));
  await checkWidth("OZ account step");
  const steps = await page.$$eval(".pr-steps li .label", (ls) => ls.map((l) => l.textContent));
  if (steps.join("|") !== "Connect|Smart account|Policy rules|Fund it|Supply and borrow|Set protection|Dashboard") throw new Error(`step strip: ${steps.join(", ")}`);
  console.log(`[${secs()}] signer ${await text("signer")}; steps: ${steps.join(", ")}`);

  // A smart account the test key does not own is refused, and nothing is signed.
  await setInput("oz-address", FOREIGN_OZ);
  await page.click('[data-testid="oz-connect"]');
  await until("foreign account refused", () => !!document.querySelector('[data-testid="error"]'), STEP_TIMEOUT, null, true);
  const refusedForeign = await errorText();
  if (!/no rule that lets .* sign alone/.test(refusedForeign ?? "")) throw new Error(`foreign account: ${refusedForeign}`);
  report.refusedForeign = refusedForeign;
  console.log(`[${secs()}] foreign smart account: ${refusedForeign}`);

  await signed("deploy OZ account", "oz-deploy", ["deploy an OpenZeppelin smart account", "Default rule signed by Delegated(your test key", "no policies"]);
  await until("friendbot funds the account, rules step", () => document.body.dataset.stage === "rules");

  // ---------- a rule left from the replaced policy is removed first ----------
  const secret = await page.evaluate(() => localStorage.getItem("parachute.protect.testkey"));
  if (!secret) throw new Error("stale rule: no test key in the page's storage");
  const planted = await plantStaleRule(secret);
  if (planted) {
    report.steps.push({ step: "plant a rule for the replaced policy (node)", tx: planted });
    console.log(`[${secs()}] plant a rule for the replaced policy (node): ${planted}`);
    await page.reload({ waitUntil: "networkidle0" });
    if (await page.$('[data-testid="use-test-key"]')) {
      await page.click('[data-testid="kind-oz"]');
      await page.click('[data-testid="use-test-key"]');
    }
    await until("rules step with the old rule", () => document.body.dataset.stage === "rules" && document.querySelectorAll('[data-testid="oz-rule-stale"]').length === 1);
    await checkWidth("old rule listed");
    const s1 = Date.now();
    await page.click('[data-testid="oz-add-rules"]');
    await signOpen("remove the old rule", ["remove_context_rule(rule 1)", "__check_auth", "under rule 0"], s1);
  } else {
    console.log(`[${secs()}] the replaced policy ${OLD_POLICY} is gone from testnet: old-rule step skipped`);
  }

  // ---------- Parachute's two rules: each is read back once the one before it lands ----------
  const s0 = Date.now();
  if (!planted) await page.click('[data-testid="oz-add-rules"]');
  await page.click('[data-testid="oz-add-rules"]');
  await signOpen("add rule 1 of 2 (pool)", ['add_context_rule "parachute pool": calls to Blend pool, no signers, checked by Parachute policy', "__check_auth", "under rule 0", "covered by this transaction's signature"], s0);
  await signOpen("add rule 2 of 2 (PUSD)", ['add_context_rule "parachute debt": calls to PUSD token, no signers, checked by Parachute policy', "(2 of 2)"]);
  // ---------- the rules' rent: past the 30 days a public keeper needs before it keeps them alive ----------
  await signOpen("pay the rules' rent", ["extend the rent of your smart account", "ContextRuleData(", "PolicyData(", "about 180 days", "no contract runs"]);
  {
    const chain = nodeChain();
    const account = core.ozAccountId(chain, Keypair.fromSecret(secret).publicKey(), 0);
    const rules = await core.ozRules(chain, Keypair.fromSecret(secret).publicKey(), core.ozPolicy(core.mergeDeployment(deployment)).policy, account);
    if (!rules) throw new Error("rules' rent: the policy reports no rules");
    const live = await core.ozRuleTtlEntries(chain, account, rules);
    const days = (live.liveUntil - live.latestLedger) / core.LEDGERS_PER_DAY;
    report.ruleTtlDays = days;
    console.log(`[${secs()}] rules ${rules.pool} and ${rules.debt} and their policy entry live ${days.toFixed(1)} more days`);
    if (live.liveUntil - live.latestLedger <= core.WATCHED_EXTEND_WITHIN_LEDGERS) throw new Error(`rules' rent: the entries live ${days.toFixed(1)} days, not past 30`);
  }
  await until("open stage", () => document.body.dataset.stage === "open");

  // ---------- open, protect ----------
  await signed("supply collateral and borrow", "open", ["supply collateral", "borrow", "your smart account", "under rule 0", "covered by this transaction's signature"]);
  // The whole borrow is in the account: keep it all (the protect e2e covers trimming it).
  await until("reserve stage", () => document.body.dataset.stage === "reserve");
  await page.click('[data-testid="skip-reserve"]');
  await until("protect stage", () => document.body.dataset.stage === "protect");
  await setInput("trigger", "1.05");
  await setInput("target", "1.15");
  await setInput("cap", "500");
  await checkWidth("settings");
  await signed("turn on protection", "settings-submit", ["Parachute guard.register", "trigger 1.050, target 1.150, cap 500 PUSD"]);
  await until("dashboard", () => document.body.dataset.stage === "dashboard");
  const opened = { status: await text("protection-status"), hf: await text("hf-value"), collateral: await text("collateral-value"), debt: await text("debt-value"), reserve: await text("reserve-value") };
  report.opened = opened;
  console.log(`[${secs()}] dashboard: ${JSON.stringify(opened)}`);
  if (opened.status !== "Protection on") throw new Error(`status is "${opened.status}"`);

  // ---------- pause through the policy: the rescue is refused ----------
  await signed("pause protection (policy)", "pause", ["Parachute policy.set_paused(your smart account", "true): pause rescues of that account"]);
  await until("paused", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection paused");
  await drill("crash drill while paused", /rescue was refused: .*PolicyError::Paused \(722\)/);

  // ---------- resume: a rescue lands, approved by the policy alone ----------
  await signed("resume protection (policy)", "resume", ["Parachute policy.set_paused(your smart account", "false): resume rescues of that account"]);
  await until("resumed", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection on");
  const rescue = await drill("crash drill", /rescued your loan/);
  await until("history line", () => document.querySelectorAll('[data-testid="history-line"]').length > 0, 120_000);
  report.history = await page.$$eval('[data-testid="history-line"]', (lis) => lis.map((li) => ({ text: li.innerText.replace(/\s+/g, " "), tx: li.querySelector("a.txlink")?.getAttribute("href") })));
  console.log(`[${secs()}] history: ${report.history.map((h) => `${h.text} ${h.tx}`).join(" | ")}`);
  if (!report.history.some((h) => rescue.tx && h.tx === rescue.tx)) throw new Error(`the rescue ${rescue.tx} is not in the history`);

  mkdirSync(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: true });
  console.log(`screenshot: ${SCREENSHOT}`);
} catch (e) {
  failed = true;
  console.error(`FAILED at ${secs()}: ${e?.message ?? e}`);
  const shot = process.env.E2E_SCREENSHOT ? SCREENSHOT : join(mkdtempSync(join(tmpdir(), "parachute-e2e-failed-")), "screenshot-protect-oz-failed.png");
  mkdirSync(dirname(shot), { recursive: true });
  await page.screenshot({ path: shot, fullPage: true }).then(() => console.error(`failure screenshot: ${shot}`)).catch(() => undefined);
} finally {
  report.log = await page
    .$$eval('[data-testid="log"] li', (lis) => lis.map((li) => ({ kind: li.className, text: li.querySelector(".text")?.textContent ?? "", tx: li.querySelector("a.txlink")?.getAttribute("href") ?? null })))
    .catch(() => []);
  report.seconds = (Date.now() - t0) / 1000;
  await browser.close().catch(() => browser.process()?.kill("SIGKILL"));
  if (server) await new Promise((r) => server.httpServer.close(r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}

if (report.consoleErrors.length || report.overflow.length) failed = true;
if (report.overflow.length) console.log(`overflow at ${WIDTH} px after: ${report.overflow.map((o) => o.where).join(", ")}`);
if (process.env.E2E_REPORT) writeFileSync(fromCaller(process.env.E2E_REPORT), JSON.stringify(report, null, 2));
console.log(`\n=== /protect OpenZeppelin e2e: ${failed ? "FAILED" : "passed"} in ${report.seconds.toFixed(0)} s`);
for (const l of report.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
console.log(`  console errors: ${report.consoleErrors.length ? report.consoleErrors.join(" | ") : "none"}`);
process.exit(failed ? 1 : 0);
