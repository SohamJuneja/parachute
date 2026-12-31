// End-to-end check of /protect's passkey path against testnet, in the local Chrome, with a virtual
// WebAuthn authenticator (Chrome DevTools Protocol WebAuthn domain: a platform authenticator with
// user verification, so every passkey prompt is answered at once, as Face ID or Windows Hello would).
//
//   npm run build -w web && npm run e2e:passkey -w web
//
// Drives it the way a visitor would, reading back every transaction before signing it:
//   "Protect with a passkey" -> the fee key (friendbot) -> create a passkey and deploy (the Smart
//   Account Kit deploys the OZ account with the passkey as its one signer; node checks its Default
//   rule's signer is External(WebAuthn verifier, that passkey's public key)) -> friendbot funds the
//   account -> Parachute's two policy rules (the passkey signs each) -> their rent (the fee key alone;
//   node checks they live more than 30 days) -> supply + borrow -> set protection -> pause through the
//   policy -> crash drill (refused with PolicyError::Paused 722) -> resume -> crash drill (a rescue
//   lands, approved by the policy alone, and shows in the history) -> reload: the page finds the
//   account again from the kit's storage. The authenticator's signature counter must rise with every
//   passkey signature: the passkey signed the rules, the loan, the registration, pause and resume.
// The crash drill takes the shared demo oracle's lock (core crashDrill) and may wait for another
// visitor's run first.
//
// Saves a screenshot (E2E_SCREENSHOT, default docs/screenshot-protect-passkey.png) and the full report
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
const PORT = Number(process.env.E2E_PORT ?? 4177);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-protect-passkey.png");
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
const STEP_TIMEOUT = 3 * 60_000;
const DRILL_TIMEOUT = 10 * 60_000;
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"));
const POLICY = deployment.contracts.oz_policy;
if (!POLICY) throw new Error("deployments/testnet.json has no contracts.oz_policy (npm run deploy:oz-policy)");
const core = await import("../../packages/core/src/index.ts");
const { Keypair, Networks, scValToNative } = await import("@stellar/stellar-sdk");

const nodeChain = () => core.makeChain({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.TESTNET, explorer: "https://stellar.expert/explorer/testnet", print: () => undefined, log: () => undefined });


/** The account the deploy transaction made (its return value), and the fee key that sent it. */
async function accountFromDeploy(chain, link, feeSecret) {
  const hash = link?.split("/").pop();
  if (!hash) throw new Error("no deploy transaction in the log");
  const r = await chain.server.getTransaction(hash);
  if (r.status !== "SUCCESS") throw new Error(`deploy ${hash}: ${r.status}`);
  return { id: scValToNative(r.returnValue), fee: Keypair.fromSecret(feeSecret).publicKey() };
}

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = (process.env.E2E_URL ?? server.resolvedUrls.local[0]).replace(/\/$/, "");
const url = `${base}/protect/`;
console.log(server ? `serving ${url}` : `testing deployed site ${url}`);

const profile = mkdtempSync(join(tmpdir(), `parachute-passkey-e2e-${PORT}-`));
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
// The virtual authenticator: a platform passkey (internal transport, resident keys, user verification on).
const cdp = await page.createCDPSession();
await cdp.send("WebAuthn.enable", { enableUI: false });
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});
/** The authenticator's credentials: one per passkey made, each with its signature counter. */
const credentials = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
const signCount = async () => (await credentials()).reduce((n, c) => n + c.signCount, 0);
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
async function signOpen(name, expect, s0 = Date.now(), passkey = true) {
  await until(`${name}: readback`, () => !!document.querySelector('[data-testid="readback"]'));
  const readback = await page.$eval('[data-testid="readback"]', (el) => el.innerText);
  for (const e of expect) if (!readback.includes(e)) throw new Error(`${name}: readback lacks "${e}":\n${readback}`);
  // The passkey path has no Delegated owner entry: the account's own entry carries the passkey's signature.
  if (readback.includes("__check_auth")) throw new Error(`${name}: readback has a __check_auth entry, which only the wallet path adds:\n${readback}`);
  const signs = passkey ? "your passkey signs your smart account's authorization above" : "Nothing here needs your passkey";
  if (!readback.includes(signs)) throw new Error(`${name}: readback lacks "${signs}":\n${readback}`);
  const count0 = await signCount();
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
  const count1 = await signCount();
  if (passkey ? count1 !== count0 + 1 : count1 !== count0) throw new Error(`${name}: the passkey signed ${count1 - count0} time(s), expected ${passkey ? 1 : 0}`);
  report.steps.push({ step: name, seconds: (Date.now() - s0) / 1000, tx, passkeySignatures: count1 - count0, readback });
  await checkWidth(name);
  console.log(`[${secs()}] ${name}: ${tx}${passkey ? " (passkey signed)" : ""}`);
  return tx;
}

/** Clicks an action, then signOpen; waits until nothing is busy. */
async function signed(name, testid, expect = [], passkey = true) {
  const s0 = Date.now();
  await page.click(`[data-testid="${testid}"]`);
  const tx = await signOpen(name, expect, s0, passkey);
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

  // ---------- the passkey path: the fee key, then a passkey and its account ----------
  await page.click('[data-testid="kind-passkey"]');
  await page.click('[data-testid="use-passkey"]');
  await until("fee key", () => document.body.dataset.stage === "deploy" && !!document.querySelector('[data-testid="passkey-create"]'));
  await checkWidth("passkey account step");
  const steps = await page.$$eval(".pr-steps li .label", (ls) => ls.map((l) => l.textContent));
  if (steps.join("|") !== "Connect|Smart account|Policy rules|Fund it|Supply and borrow|Set protection|Dashboard") throw new Error(`step strip: ${steps.join(", ")}`);
  const signer = await text("signer");
  if (!/Passkey/.test(signer)) throw new Error(`signer chip: ${signer}`);
  console.log(`[${secs()}] signer ${signer}; steps: ${steps.join(", ")}`);

  const d0 = Date.now();
  await page.click('[data-testid="passkey-create"]');
  await until("passkey account deployed and funded, rules step", () => document.body.dataset.stage === "rules");
  const creds = await credentials();
  if (creds.length !== 1) throw new Error(`the authenticator holds ${creds.length} passkeys, expected 1`);
  const deployTx = await page.$$eval('[data-testid="log"] li', (lis) => lis.find((li) => /Deployed your smart account/.test(li.querySelector(".text")?.textContent ?? ""))?.querySelector("a.txlink")?.getAttribute("href") ?? null);
  const account = await page.$$eval('[data-testid="log"] li .text', (ts) => ts.map((t) => t.textContent ?? "").join("\n").match(/Deployed your smart account (C[A-Z0-9.]+)/)?.[1] ?? null);
  report.steps.push({ step: "create a passkey and deploy", seconds: (Date.now() - d0) / 1000, tx: deployTx });
  console.log(`[${secs()}] create a passkey and deploy: ${deployTx} (account ${account})`);
  // From node: the account's Default rule's one signer is External(the WebAuthn verifier, this passkey).
  const chain = nodeChain();
  const st = core.mergeDeployment(deployment);
  const feeSecret = await page.evaluate(() => localStorage.getItem("parachute.protect.passkey.fee"));
  if (!feeSecret) throw new Error("no fee key in the page's storage");
  const acct = await accountFromDeploy(chain, deployTx, feeSecret);
  if (account && !account.startsWith(acct.id.slice(0, 5))) throw new Error(`the page deployed ${account}, the transaction made ${acct.id}`);
  const rule0 = await core.ozAccountRules(chain, acct.fee, acct.id).then((rs) => rs.find((r) => r.id === 0));
  const sig = rule0?.signers?.[0];
  if (!Array.isArray(sig) || sig[0] !== "External" || sig[1] !== core.PASSKEY_KIT.verifier || rule0.signers.length !== 1 || rule0.policies.length !== 0) throw new Error(`rule 0 of ${acct.id}: ${JSON.stringify(rule0)}`);
  const pub = Buffer.from(sig[2]).subarray(0, 65).toString("hex");
  report.account = { id: acct.id, feeKey: acct.fee, signer: `External(${sig[1]}, ${pub.slice(0, 16)}...)`, deployTx };
  console.log(`[${secs()}] rule 0 of ${acct.id}: one signer, External(${sig[1]}, passkey public key ${pub.slice(0, 16)}...), no policies`);

  // ---------- Parachute's two rules (the passkey signs each), then their rent (the fee key alone) ----------
  const s0 = Date.now();
  await page.click('[data-testid="oz-add-rules"]');
  await signOpen("add rule 1 of 2 (pool)", ['add_context_rule "parachute pool": calls to Blend pool, no signers, checked by Parachute policy', "your smart account"], s0);
  await signOpen("add rule 2 of 2 (PUSD)", ['add_context_rule "parachute debt": calls to PUSD token, no signers, checked by Parachute policy', "(2 of 2)"]);
  await signOpen("pay the rules' rent", ["extend the rent of your smart account", "ContextRuleData(", "PolicyData(", "about 180 days", "no contract runs"], Date.now(), false);
  {
    const rules = await core.ozRules(chain, acct.fee, core.ozPolicy(st).policy, acct.id);
    if (!rules) throw new Error("rules' rent: the policy reports no rules");
    const live = await core.ozRuleTtlEntries(chain, acct.id, rules);
    const days = (live.liveUntil - live.latestLedger) / core.LEDGERS_PER_DAY;
    report.ruleTtlDays = days;
    console.log(`[${secs()}] rules ${rules.pool} and ${rules.debt} and their policy entry live ${days.toFixed(1)} more days`);
    if (live.liveUntil - live.latestLedger <= core.WATCHED_EXTEND_WITHIN_LEDGERS) throw new Error(`rules' rent: the entries live ${days.toFixed(1)} days, not past 30`);
  }
  await until("open stage", () => document.body.dataset.stage === "open");

  // ---------- open, protect ----------
  await signed("supply collateral and borrow", "open", ["supply collateral", "borrow", "your smart account"]);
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

  // ---------- pause through the policy (the passkey signs): the rescue is refused ----------
  await signed("pause protection (policy)", "pause", ["Parachute policy.set_paused(your smart account", "true): pause rescues of that account"]);
  await until("paused", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection paused");
  await drill("crash drill while paused", /rescue was refused: .*PolicyError::Paused \(722\)/);

  // ---------- resume: a rescue lands, approved by the policy alone, no passkey ----------
  await signed("resume protection (policy)", "resume", ["Parachute policy.set_paused(your smart account", "false): resume rescues of that account"]);
  await until("resumed", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection on");
  const before = await signCount();
  const rescue = await drill("crash drill", /rescued your loan/);
  if ((await signCount()) !== before) throw new Error("the passkey signed during the rescue: a keeper's rescue must need no passkey");
  await until("history line", () => document.querySelectorAll('[data-testid="history-line"]').length > 0, 120_000);
  report.history = await page.$$eval('[data-testid="history-line"]', (lis) => lis.map((li) => ({ text: li.innerText.replace(/\s+/g, " "), tx: li.querySelector("a.txlink")?.getAttribute("href") })));
  console.log(`[${secs()}] history: ${report.history.map((h) => `${h.text} ${h.tx}`).join(" | ")}`);
  if (!report.history.some((h) => rescue.tx && h.tx === rescue.tx)) throw new Error(`the rescue ${rescue.tx} is not in the history`);
  report.passkeySignatures = await signCount();
  console.log(`[${secs()}] the passkey signed ${report.passkeySignatures} times, the rescue none`);

  // ---------- reload: the kit's storage finds the account again ----------
  await page.reload({ waitUntil: "networkidle0" });
  await page.click('[data-testid="use-passkey"]');
  await until("found again after a reload", () => document.body.dataset.stage === "dashboard");
  const again = await page.$$eval('[data-testid="log"] li .text', (ts) => ts.map((t) => t.textContent ?? "").find((t) => /Found your passkey smart account/.test(t)) ?? null);
  if (!again || !again.includes(acct.id.slice(0, 5))) throw new Error(`after a reload: ${again}`);
  report.reload = again;
  console.log(`[${secs()}] after a reload: ${again}`);
  await checkWidth("dashboard after a reload");

  mkdirSync(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: true });
  console.log(`screenshot: ${SCREENSHOT}`);
} catch (e) {
  failed = true;
  console.error(`FAILED at ${secs()}: ${e?.message ?? e}`);
  const shot = process.env.E2E_SCREENSHOT ? SCREENSHOT : join(mkdtempSync(join(tmpdir(), "parachute-e2e-failed-")), "screenshot-protect-passkey-failed.png");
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
console.log(`\n=== /protect passkey e2e: ${failed ? "FAILED" : "passed"} in ${report.seconds.toFixed(0)} s`);
for (const l of report.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
console.log(`  console errors: ${report.consoleErrors.length ? report.consoleErrors.join(" | ") : "none"}`);
process.exit(failed ? 1 : 0);
