// End-to-end check of "Move my existing loan" on /protect, against testnet with
// the test key, in the local Chrome.
//
//   npm run build -w web && npm run e2e:migrate -w web
//
// test key -> "Make a test wallet loan" (5,000 XLM, HF 1.10 at XLM $0.225, from
// the key itself) -> deploy account -> the plan and fee estimate shown before signing
// -> each migrate transaction, planned from fresh chain state, read back and
// signed -> reserve -> set protection -> crash drill (a rescue must land on the
// moved loan and show in the history). The wallet must end with no debt and no
// collateral on the pool.
//
// Prints every log line with its tx link, saves docs/screenshot-protect-migrate.png
// (E2E_SCREENSHOT) and the full report (E2E_REPORT). Exits non-zero on any
// failed step or console error. E2E_PORT (default 4175), CHROME_PATH as in run.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";
import { overflowReport } from "./overflow.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.E2E_PORT ?? 4175);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-protect-migrate.png");
// E2E_WIDTH runs the whole flow at that viewport width (390 for a phone) and fails on sideways overflow after any step.
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
const STEP_TIMEOUT = 3 * 60_000;
// A move transaction waits while another visitor's crash demo holds the shared
// oracle (one hold is at most 120 ledgers, demo_oracle MAX_HOLD_LEDGERS, and
// a queue of them can follow), then plans it again for a fresh readback.
const LOCK_WAIT_TIMEOUT = 15 * 60_000;
// The drill may wait for another visitor's oracle lock (up to about 200 s) and then runs about 8 transactions.
const DRILL_TIMEOUT = 10 * 60_000;

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = process.env.E2E_URL ?? server.resolvedUrls.local[0];
console.log(server ? `serving ${base}` : `testing deployed site ${base}`);

const profile = mkdtempSync(join(tmpdir(), `parachute-migrate-e2e-${PORT}-`));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  protocolTimeout: DRILL_TIMEOUT + 60_000,
  defaultViewport: WIDTH ? { width: WIDTH, height: 844, isMobile: true, hasTouch: true } : { width: 1366, height: 900 },
});
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
const report = { url: base, width: WIDTH ?? 1366, steps: [], log: [], consoleErrors: [], walletKit: null, history: [], overflow: [], replans: [] };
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
  if (testid) await page.click(`[data-testid="${testid}"]`); // null: the page opened the readback by itself
  // a move first waits out another visitor's crash demo, so its readback can take that long
  await until(`${name}: readback`, () => !!document.querySelector('[data-testid="readback"]'), name.startsWith("move tx") ? LOCK_WAIT_TIMEOUT : STEP_TIMEOUT);
  let readback = await page.$eval('[data-testid="readback"]', (el) => el.innerText);
  for (const e of expect) if (!readback.includes(e)) throw new Error(`${name}: readback lacks "${e}":\n${readback}`);
  const n = (await page.$$('[data-testid="log"] li a.txlink')).length;
  const replanned = () => page.$$eval('[data-testid="log"] li .text', (els) => els.filter((e) => /planned it again from fresh chain state/i.test(e.textContent ?? "")).length);
  for (let r0 = await replanned(), tries = 0; ; tries++) {
    await page.click('[data-testid="sign"]');
    await page.waitForFunction(() => document.body.dataset.busy === "true" || !document.querySelector('[data-testid="readback"]'), { timeout: 30_000 });
    // The tx's log line is pushed after its readback closed; the page may open the next readback right after (the test loan after its trustline).
    // A move may instead wait for a crash demo and open its readback again, planned from fresh state: read it back again and sign it.
    await until(
      `${name}: landed`,
      ([k, r]) => document.querySelectorAll('[data-testid="log"] li a.txlink').length > k || [...document.querySelectorAll('[data-testid="log"] li .text')].filter((e) => /planned it again from fresh chain state/i.test(e.textContent ?? "")).length > r,
      name.startsWith("move tx") ? LOCK_WAIT_TIMEOUT : STEP_TIMEOUT,
      [n, r0],
    );
    if ((await page.$$('[data-testid="log"] li a.txlink')).length > n) break;
    if (tries >= 3) throw new Error(`${name}: planned again ${tries + 1} times`);
    r0 = await replanned();
    await until(`${name}: readback again`, () => !!document.querySelector('[data-testid="readback"]'));
    readback = await page.$eval('[data-testid="readback"]', (el) => el.innerText);
    for (const e of expect) if (!readback.includes(e)) throw new Error(`${name}: new readback lacks "${e}":\n${readback}`);
    report.replans.push({ step: name, at: secs() });
    console.log(`[${secs()}] ${name}: waited for a crash demo, planned again: signing the new readback`);
  }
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
  await page.goto(`${base}protect/`, { waitUntil: "networkidle0" });
  await page.click('[data-testid="use-test-key"]');
  await until("test key", () => document.body.dataset.stage === "deploy");
  console.log(`[${secs()}] signer: ${await text("signer")}`);

  // ---------- a plain wallet loan, the kind most Blend users have ----------
  // a fresh key has no PUSD trustline: the page reads that back first, then the loan by itself
  await signed("add a PUSD trustline", "make-test-wallet-loan", ["trustline"]);
  await signed("make a test wallet loan", null, ["Open a test loan from your wallet", "submit", "supply collateral", "borrow"]);
  await until("the wallet loan is found", () => !!document.querySelector('[data-testid="wallet-loan-found"]'));
  report.walletLoan = await text("wallet-loan");
  console.log(`[${secs()}] ${report.walletLoan}`);

  await signed("deploy account", "deploy", ["deploy a Parachute account"]);
  await until("move step", () => document.body.dataset.stage === "migrate");
  await until("estimate before signing", () => !!document.querySelector('[data-testid="move-estimate"]'));
  report.estimate = await text("move-estimate");
  console.log(`[${secs()}] estimate: ${report.estimate}`);
  const planned = Number(/^(\d+) transaction/.exec(report.estimate)?.[1] ?? "0");
  if (planned < 1) throw new Error(`no transaction count in the estimate: ${report.estimate}`);
  report.betweenTransactions = await text("between-transactions");
  if (!/neither half is protected/.test(report.betweenTransactions)) throw new Error(`no warning about the gap between transactions: ${report.betweenTransactions}`);

  // ---------- each transaction, planned from chain state just before it ----------
  report.moves = [];
  for (let n = 1; n <= planned + 2 && (await stage()) === "migrate"; n++) {
    const label = await text("move-next");
    const collect = /collect the dust/.test(label);
    // a migrate call needs the account's authorization; the dust collect is the wallet's own pool.submit
    const r = await signed(`move tx ${n} (${label})`, "move-next", collect ? ["collect the dust", "withdraw collateral"] : ["Parachute migrator.migrate", "__check_auth", "covered by this transaction's signature"]);
    report.moves.push({ n, label, collect, tx: r.tx });
  }
  if ((await stage()) === "migrate") throw new Error(`still moving after ${planned + 2} transactions`);
  if (report.moves.length !== planned) console.log(`[${secs()}] note: planned ${planned} transactions, signed ${report.moves.length}`);
  const moved = await page.$$eval('[data-testid="log"] li .text', (els) => els.some((e) => /wallet owes nothing and holds no collateral/.test(e.textContent ?? "")));
  if (!moved) throw new Error("no log line says the wallet's loan is gone");

  // ---------- reserve and protection ----------
  await until("reserve step", () => document.body.dataset.stage === "reserve");
  await setInput("reserve-amount", "150");
  await signed("put 150 PUSD in the reserve", "reserve", ["PUSD token.transfer 150 PUSD"]);
  await until("protect stage", () => document.body.dataset.stage === "protect");
  await setInput("trigger", "1.05");
  await setInput("target", "1.15");
  await setInput("cap", "150");
  await signed("turn on protection", "settings-submit", ["Parachute guard.register", "trigger 1.050, target 1.150, cap 150 PUSD"]);
  await until("dashboard", () => document.body.dataset.stage === "dashboard");
  report.dashboard = { status: await text("protection-status"), hf: await text("hf-value"), collateral: await text("collateral-value"), debt: await text("debt-value"), reserve: await text("reserve-value") };
  console.log(`[${secs()}] dashboard: ${JSON.stringify(report.dashboard)}`);
  if (report.dashboard.status !== "Protection on") throw new Error(`status is "${report.dashboard.status}"`);

  // ---------- a rescue lands on the moved loan ----------
  const rescue = await drill("crash drill", /rescued your loan/);
  await until("history line", () => document.querySelectorAll('[data-testid="history-line"]').length > 0, 120_000);
  report.history = await page.$$eval('[data-testid="history-line"]', (lis) => lis.map((li) => ({ text: li.innerText.replace(/\s+/g, " "), tx: li.querySelector("a.txlink")?.getAttribute("href") })));
  if (!report.history.some((h) => rescue.tx && h.tx === rescue.tx)) throw new Error(`the rescue ${rescue.tx} is not in the history`);

  mkdirSync(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: true });
  console.log(`screenshot: ${SCREENSHOT}`);
} catch (e) {
  failed = true;
  console.error(`FAILED at ${secs()}: ${e?.message ?? e}`);
  // A failed run's screenshot goes to E2E_SCREENSHOT when it is set, else to a new temp folder; never to docs/.
  const shot = process.env.E2E_SCREENSHOT ? SCREENSHOT : join(mkdtempSync(join(tmpdir(), "parachute-e2e-failed-")), "screenshot-protect-migrate-failed.png");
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

if (report.consoleErrors.length) failed = true;
if (process.env.E2E_REPORT) writeFileSync(fromCaller(process.env.E2E_REPORT), JSON.stringify(report, null, 2));
console.log(`\n=== /protect move e2e: ${failed ? "FAILED" : "passed"} in ${report.seconds.toFixed(0)} s`);
for (const l of report.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
console.log(`  console errors: ${report.consoleErrors.length ? report.consoleErrors.join(" | ") : "none"}`);
process.exit(failed ? 1 : 0);
