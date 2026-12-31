// End-to-end check of /protect against testnet with the test key, in the local Chrome.
//
//   npm run build -w web && npm run e2e:protect -w web
//
// Serves web/dist (or E2E_URL), checks the demo page links to /protect/, then
// drives the whole flow the way a visitor would, reading back every
// transaction before signing it:
//   test key -> deploy account -> friendbot funds it -> supply + borrow ->
//   reserve (keep 600 PUSD: PUSD trustline, then the rest to the wallet) ->
//   set protection -> pause -> crash drill (the rescue must be refused while
//   paused) -> resume -> crash drill (a rescue must land and show in the
//   history with its tx link and the keeper's fee) -> change settings ->
//   withdraw reserve -> repay.
// The dashboard's oracle check must say, calmly, that the demo oracle is off the
// market and why that is expected on the demo pool. At the end the page is reloaded with the
// providers' XLM price following the pool's (oracle.mjs), and it must say they agree.
// It also opens the Wallets Kit picker once to check the kit loads (no wallet
// is installed in the test profile, so nothing is connected).
//
// Prints every log line with its tx link, saves docs/screenshot-protect.png
// (E2E_SCREENSHOT) and the full report (E2E_REPORT). Exits non-zero on any
// failed step or console error. E2E_PORT, CHROME_PATH as in run.mjs.
// E2E_WIDTH=390 runs it at phone width and also fails on sideways overflow.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";
import { marketFollowsPool, oracleShown } from "./oracle.mjs";
import { overflowReport } from "./overflow.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.E2E_PORT ?? 4174);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-protect.png");
const STRESS_SHOT = process.env.E2E_STRESS_SCREENSHOT ? fromCaller(process.env.E2E_STRESS_SCREENSHOT) : join(ROOT, "docs", "screenshot-protect-stress.png");
// E2E_WIDTH runs the whole flow at that viewport width (390 for a phone) and fails on sideways overflow after any step.
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
const STEP_TIMEOUT = 3 * 60_000;
// The drill may wait for another visitor's oracle lock (up to about 200 s) and then runs about 8 transactions.
const DRILL_TIMEOUT = 10 * 60_000;

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = process.env.E2E_URL ?? server.resolvedUrls.local[0];
console.log(server ? `serving ${base}` : `testing deployed site ${base}`);

const profile = mkdtempSync(join(tmpdir(), `parachute-protect-e2e-${PORT}-`));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  protocolTimeout: DRILL_TIMEOUT + 60_000,
  defaultViewport: WIDTH ? { width: WIDTH, height: 844, isMobile: true, hasTouch: true } : { width: 1366, height: 900 },
});
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
const report = { url: base, width: WIDTH ?? 1366, steps: [], log: [], consoleErrors: [], walletKit: null, history: [], overflow: [] };
let failed = false;

const page = await browser.newPage();
page.on("console", (m) => {
  if (m.type() === "error") report.consoleErrors.push(m.text());
});
page.on("pageerror", (e) => report.consoleErrors.push(`pageerror: ${e.message}`));

const stage = () => page.evaluate(() => document.body.dataset.stage);
const errorText = () => page.$eval('[data-testid="error"]', (el) => el.textContent).catch(() => null);

/** Waits until the page is idle (nothing busy) and `pred` holds, failing fast on an error line. */
async function until(what, pred, timeout = STEP_TIMEOUT, arg = null) {
  const end = Date.now() + timeout;
  for (;;) {
    const err = await errorText();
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

/** Clicks an action, checks the readback, signs, waits for it to land. */
async function signed(name, testid, expect = []) {
  const s0 = Date.now();
  await page.click(`[data-testid="${testid}"]`);
  return signShown(name, expect, s0);
}

/** Signs the readback on screen (one the page prepared by itself, after the transaction before it landed). */
async function signShown(name, expect = [], s0 = Date.now()) {
  await until(`${name}: readback`, () => !!document.querySelector('[data-testid="readback"]'));
  const readback = await page.$eval('[data-testid="readback"]', (el) => el.innerText);
  for (const e of expect) if (!readback.includes(e)) throw new Error(`${name}: readback lacks "${e}":\n${readback}`);
  const n = (await page.$$('[data-testid="log"] li a.txlink')).length;
  await page.click('[data-testid="sign"]');
  // The tx's log line is pushed after its readback closed; the page may open the next readback right after (the withdrawal after its trustline).
  await until(`${name}: landed`, (k) => document.querySelectorAll('[data-testid="log"] li a.txlink').length > k, STEP_TIMEOUT, n);
  await until(`${name}: settled`, () => document.body.dataset.busy === "false", STEP_TIMEOUT);
  // The signed transaction's own line ("<title>: done."), not a follow-up such as friendbot funding the new account.
  const last = await page.$$eval(
    '[data-testid="log"] li',
    (lis, k) => {
      const fresh = lis.filter((l) => l.querySelector("a.txlink")).slice(k);
      const li = fresh.find((l) => /: done\.$/.test(l.querySelector(".text")?.textContent ?? "")) ?? fresh[0];
      return { text: li?.querySelector(".text")?.textContent ?? "", tx: li?.querySelector("a.txlink")?.getAttribute("href") ?? null };
    },
    n,
  );
  report.steps.push({ step: name, seconds: (Date.now() - s0) / 1000, tx: last.tx, readback });
  await checkWidth(name);
  console.log(`[${secs()}] ${name}: ${last.tx}`);
  return last;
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

/** With E2E_WIDTH: records what sticks out past the screen edge at this point of the flow. */
async function checkWidth(where) {
  if (!WIDTH) return;
  const r = await overflowReport(page);
  if (r.scrollWidth > WIDTH || r.offenders.length) {
    report.overflow.push({ where, scrollWidth: r.scrollWidth, offenders: r.offenders });
    console.log(`[${secs()}] OVERFLOW at ${WIDTH} px after ${where}: page ${r.scrollWidth} px wide\n  ${r.offenders.join("\n  ")}`);
  }
}

const text = (testid) => page.$eval(`[data-testid="${testid}"]`, (el) => el.textContent ?? "");

try {
  // ---------- the demo page links here ----------
  await page.goto(base, { waitUntil: "networkidle0" });
  const href = await page.$eval('[data-testid="protect-link"]', (a) => [a.textContent, a.href]);
  if (href[0].trim() !== "Protect a loan of your own") throw new Error(`demo link text is "${href[0]}"`);
  console.log(`demo page links "${href[0].trim()}" -> ${href[1]}`);
  await page.goto(href[1], { waitUntil: "networkidle0" });

  // ---------- Wallets Kit loads and lists Varial (no wallet is installed here) ----------
  await page.click('[data-testid="connect-wallet"]');
  try {
    await page.waitForFunction(() => /Varial/.test(document.body.innerHTML) || [...document.querySelectorAll("*")].some((e) => e.shadowRoot && /Varial/.test(e.shadowRoot.innerHTML)), { timeout: 20_000 });
    report.walletKit = "the Stellar Wallets Kit picker opened and lists Varial";
  } catch {
    report.walletKit = "the Wallets Kit picker did not show Varial within 20 s";
  }
  console.log(`[${secs()}] wallet button: ${report.walletKit}`);
  await page.goto(href[1], { waitUntil: "networkidle0" });
  report.consoleErrors.length = 0; // the kit's picker probes for absent extensions; only the flow below counts

  // ---------- open a protected loan with the test key ----------
  await page.click('[data-testid="use-test-key"]');
  await until("test key", () => document.body.dataset.stage === "deploy");
  await checkWidth("test key");
  const signer = await text("signer");
  console.log(`[${secs()}] signer: ${signer}`);

  await signed("deploy account", "deploy", ["deploy a Parachute account", "rescue delegate"]);
  await until("friendbot funds the account", () => document.body.dataset.stage === "open");
  const hfOpen = await text("hf-estimate");
  await signed("supply collateral and borrow", "open", ["supply collateral", "borrow", "__check_auth", "covered by this transaction's signature"]);

  // ---------- the reserve: the whole borrow is in the account; keep what rescues need, send the rest to the wallet ----------
  await until("reserve stage", () => document.body.dataset.stage === "reserve");
  {
    const why = await text("reserve-why");
    const suggested = await page.$eval('[data-testid="reserve-amount"]', (el) => el.value);
    const debt = Number((await text("step-reserve")).match(/holds all ([\d,.]+) PUSD/)?.[1]?.replace(/,/g, "") ?? NaN);
    report.reserve = { suggested, why, borrowed: debt };
    console.log(`[${secs()}] reserve suggested ${suggested} of ${debt} PUSD: ${why}`);
    if (!new RegExp(`^${Number(suggested).toLocaleString("en-US")} PUSD covers the first 2 rescues if XLM keeps falling`).test(why)) throw new Error(`reserve line: ${why}`);
    if (!(Number(suggested) > 0 && Number(suggested) < debt / 2)) throw new Error(`the suggested reserve ${suggested} is not a small part of the ${debt} PUSD borrowed`);
  }
  await checkWidth("reserve step");
  // 600, not the suggestion: the steps below withdraw 50 and repay 100 from the reserve after a rescue has spent from it.
  await setInput("reserve-amount", "600");
  await signed("add PUSD trustline", "reserve-trim", ["trustline"]);
  await signShown("keep 600 PUSD, send the rest to the wallet", ["PUSD token.transfer", "from your Parachute account"]);
  await until("protect stage", () => document.body.dataset.stage === "protect");
  if ((await text("reserve-line")).indexOf("Reserve: 600 PUSD") < 0) throw new Error(`reserve after the step: ${await text("reserve-line")}`);

  await setInput("trigger", "1.05");
  await setInput("target", "1.15");
  await setInput("cap", "500");
  // The stress panel under the form follows it, with the loan's amounts and the pool's live rates.
  await until(
    "stress panel follows the settings",
    () => {
      const v = (k) => document.querySelector(`[data-testid="stress-${k}"]`)?.value;
      return v("trigger") === "1.05" && v("target") === "1.15" && v("cap") === "500" && /XLM \$0\.\d+/.test(document.querySelector('[data-testid="stress-first"]')?.textContent ?? "");
    },
    20_000,
  );
  await checkWidth("settings form and stress panel");
  report.stress = await page.$eval('[data-testid="stress"]', (el) => el.innerText);
  const stressPanel = await page.$('[data-testid="stress"]');
  await stressPanel.screenshot({ path: STRESS_SHOT });
  console.log(`[${secs()}] stress panel: ${(await text("stress-first")).trim()}; ${(await text("stress-liq")).trim()} (${STRESS_SHOT})`);
  await signed("turn on protection", "settings-submit", ["Parachute guard.register", "trigger 1.050, target 1.150, cap 500 PUSD"]);
  await until("dashboard", () => document.body.dataset.stage === "dashboard");
  const opened = { hfAtOpen: hfOpen, status: await text("protection-status"), hf: await text("hf-value"), collateral: await text("collateral-value"), debt: await text("debt-value"), reserve: await text("reserve-value") };
  report.opened = opened;
  console.log(`[${secs()}] dashboard: ${JSON.stringify(opened)}`);
  if (opened.status !== "Protection on") throw new Error(`status is "${opened.status}"`);
  // The Telegram link (deployments/alerts.json): t.me/<bot>?start=<this account>, or none while no bot is set.
  const alertsBot = JSON.parse(readFileSync(join(ROOT, "deployments", "alerts.json"), "utf8")).bot;
  const alerts = await page.evaluate(() => {
    const a = document.querySelector('[data-testid="alerts-link"]');
    const acct = document.querySelector('[data-testid="dashboard"] a[href*="/contract/"]')?.getAttribute("href")?.split("/contract/")[1];
    return { href: a?.getAttribute("href") ?? null, text: a?.textContent ?? null, acct };
  });
  if (alertsBot) {
    if (alerts.href !== `https://t.me/${alertsBot}?start=${alerts.acct}` || alerts.text !== "Get alerts on Telegram") throw new Error(`alerts link ${JSON.stringify(alerts)}`);
    console.log(`[${secs()}] alerts link: ${alerts.href}`);
  } else if (alerts.href) throw new Error(`an alerts link with no bot in deployments/alerts.json: ${alerts.href}`);

  // ---------- the oracle check: the demo oracle is not the market, and the page says so ----------
  const warned = await oracleShown(page);
  report.oracle = { live: warned };
  console.log(`[${secs()}] oracle check (live providers): ${warned.verdict}: ${warned.text}`);
  if (warned.verdict !== "expected" || !/this pool's oracle is \d+% off the market, as expected here/.test(warned.text)) throw new Error("the oracle check does not say the demo pool is off the market");
  if (/Warning/.test(warned.text) || warned.boxed) throw new Error("the demo pool's expected disagreement looks like a warning");
  if (!/expected on the demo pool: its oracle is a demo oracle, set by hand and crashed on purpose/.test(warned.text)) throw new Error("the oracle check does not say why that is expected on the demo pool");
  await page.click('[data-testid="oracle-check"] summary');
  const rows = await page.$$eval('[data-testid="oracle-table"] tr', (trs) => trs.map((t) => t.innerText.replace(/\s+/g, " ")));
  report.oracle.rows = rows;
  for (const p of ["The pool's oracle", "Reflector", "RedStone", "Chainlink", "Pyth", "Median"]) if (!rows.some((r) => r.includes(p))) throw new Error(`the oracle table lacks ${p}`);
  await checkWidth("oracle check, table open");
  if (process.env.E2E_ORACLE_SCREENSHOT) await (await page.$('[data-testid="dashboard"]')).screenshot({ path: fromCaller(process.env.E2E_ORACLE_SCREENSHOT) });
  await page.click('[data-testid="oracle-check"] summary');

  // ---------- pause: a rescue is refused ----------
  await signed("pause protection", "pause", ["set_paused(true)"]);
  await until("paused", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection paused");
  await drill("crash drill while paused", /rescue was refused: .*Paused \(103\)/);

  // ---------- resume: a rescue lands and shows in the history ----------
  await signed("resume protection", "resume", ["set_paused(false)"]);
  await until("resumed", () => document.querySelector('[data-testid="protection-status"]')?.textContent === "Protection on");
  const rescue = await drill("crash drill", /rescued your loan/);
  await until("history line", () => document.querySelectorAll('[data-testid="history-line"]').length > 0, 120_000);
  report.history = await page.$$eval('[data-testid="history-line"]', (lis) => lis.map((li) => ({ text: li.innerText.replace(/\s+/g, " "), tx: li.querySelector("a.txlink")?.getAttribute("href") })));
  console.log(`[${secs()}] history: ${report.history.map((h) => `${h.text} ${h.tx}`).join(" | ")}`);
  if (!report.history.some((h) => rescue.tx && h.tx === rescue.tx)) throw new Error(`the rescue ${rescue.tx} is not in the history`);

  // ---------- settings, reserve, repay ----------
  await page.click('[data-testid="change-settings"]');
  await setInput("trigger", "1.08");
  await setInput("target", "1.20");
  await setInput("cap", "400");
  await signed("change settings", "settings-submit", ["trigger 1.080, target 1.200, cap 400 PUSD"]);
  await until("settings shown", () => /Trigger 1\.080, target 1\.200, cap 400 PUSD/.test(document.querySelector('[data-testid="dashboard"]')?.textContent ?? ""));

  // The trustline came with the reserve step.
  await until("withdraw available", () => !!document.querySelector('[data-testid="withdraw"]'));
  const reserveBefore = await text("reserve-value");
  await setInput("withdraw-amount", "50");
  await signed("withdraw 50 PUSD of reserve", "withdraw", ["PUSD token.transfer 50 PUSD from your Parachute account"]);
  const debtBefore = await text("debt-value");
  await setInput("repay-amount", "100");
  await signed("repay 100 PUSD", "repay", ["repay 100 PUSD"]);
  await new Promise((r) => setTimeout(r, 2000));
  report.closing = { reserveBefore, reserveAfter: await text("reserve-value"), debtBefore, debtAfter: await text("debt-value"), hf: await text("hf-value"), status: await text("protection-status") };
  console.log(`[${secs()}] closing: ${JSON.stringify(report.closing)}`);

  mkdirSync(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: true });
  console.log(`screenshot: ${SCREENSHOT}`);

  // ---------- the oracle check when the providers agree with the pool ----------
  const changed = await marketFollowsPool(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="use-test-key"]');
  await page.click('[data-testid="use-test-key"]');
  await until("dashboard after a reload", () => document.body.dataset.stage === "dashboard");
  // A visitor's crash landing between two reads of one check can still split them; the next check (60 s at most) agrees.
  const calm = await oracleShown(page, ["agree"], 90_000).catch(async () => oracleShown(page));
  report.oracle.agreeing = { ...calm, repliesChanged: changed() };
  console.log(`[${secs()}] oracle check (providers' XLM following the pool's, ${changed()} replies changed): ${calm.verdict}: ${calm.text}`);
  if (calm.verdict !== "agree" || changed() < 3 || !/the pool's prices agree with the market\. XLM is/.test(calm.text)) throw new Error("the oracle check does not say the pool and the providers agree");
  await checkWidth("oracle check, agreeing");
  if (process.env.E2E_ORACLE_SCREENSHOT) await (await page.$('[data-testid="dashboard"]')).screenshot({ path: fromCaller(process.env.E2E_ORACLE_SCREENSHOT.replace(/(\.png)?$/, "-agree.png")) });
} catch (e) {
  failed = true;
  console.error(`FAILED at ${secs()}: ${e?.message ?? e}`);
  // A failed run's screenshot goes to E2E_SCREENSHOT when it is set, else to a new temp folder; never to docs/.
  const shot = process.env.E2E_SCREENSHOT ? SCREENSHOT : join(mkdtempSync(join(tmpdir(), "parachute-e2e-failed-")), "screenshot-protect-failed.png");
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
console.log(`\n=== /protect e2e: ${failed ? "FAILED" : "passed"} in ${report.seconds.toFixed(0)} s`);
for (const l of report.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
console.log(`  console errors: ${report.consoleErrors.length ? report.consoleErrors.join(" | ") : "none"}`);
process.exit(failed ? 1 : 0);
