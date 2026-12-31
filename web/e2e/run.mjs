// End-to-end check of the built site against testnet, in the local Chrome.
//
//   npm run build -w web && npm run e2e -w web [-- runs]
//
// Serves web/dist with Vite's preview server, opens it in Chrome through
// puppeteer-core (CHROME_PATH, or the default Windows install), presses
// "Run the crash" `runs` times back to back (default 2, a fresh page each
// time), and reports per run: the runtime, every log line with its tx link,
// every console error or page error, and whether the run had to wait for the
// shared oracle lock (the "Another visitor is running the crash" message) and
// for how long. The final state of the last run is saved to
// docs/screenshot-final.png at 1366 px wide. Exits non-zero if a run fails or
// the console shows an error.
//
// Environment: E2E_URL to test a deployed site (for example the live GitHub
// Pages URL) instead of serving web/dist; E2E_PORT (default 4173) for the
// local preview server, so several instances can run side by side; E2E_SCREENSHOT to save the screenshot
// elsewhere; E2E_REPORT to write the full report as JSON; CHROME_PATH;
// E2E_WIDTH=390 to run at phone width, failing on sideways overflow.
//
// Before the first run it checks the idle page: both cards show the recorded run
// from docs/evidence.json, "Why early matters" shows the numbers computed from
// research/blend_mainnet_liquidations.csv and research/backtest_fills.csv, "How the cord works" is there, and the stress
// panel shows the levels packages/core/src/stress.ts gives for the demo loan, and
// follows its price slider. It saves docs/screenshot-idle.png and
// docs/screenshot-stress.png (E2E_IDLE_SCREENSHOT, E2E_STRESS_SCREENSHOT), then
// checks that pressing the button clears the recorded cards.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";
import { overflowReport } from "./overflow.mjs";
import { liquidationStats } from "../../packages/core/src/liquidation-stats.ts";
import { stressTest } from "../../packages/core/src/stress.ts";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const RUNS = Number(process.argv[2] ?? 2);
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
// A run that waits behind another takes about 2 x 140 s; an orphaned lock (a
// closed tab mid-run) adds up to 40 ledgers (200 s) before it expires.
const RUN_TIMEOUT_MS = 15 * 60 * 1000;
const PORT = Number(process.env.E2E_PORT ?? 4173);
// E2E_WIDTH runs at that viewport width (390 for a phone) and fails on sideways overflow, checked idle, every 5 s of a run and at its end.
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error(`E2E_PORT must be a port number, got "${process.env.E2E_PORT}"`);
// Relative paths are taken from where npm was run (INIT_CWD), not from web/,
// which is the working directory of `npm run e2e -w web`.
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-final.png");
const IDLE_SHOT = process.env.E2E_IDLE_SCREENSHOT ? fromCaller(process.env.E2E_IDLE_SCREENSHOT) : join(ROOT, "docs", "screenshot-idle.png");
const STRESS_SHOT = process.env.E2E_STRESS_SCREENSHOT ? fromCaller(process.env.E2E_STRESS_SCREENSHOT) : join(ROOT, "docs", "screenshot-stress.png");
const EVIDENCE = JSON.parse(readFileSync(join(ROOT, "docs", "evidence.json"), "utf8"));
const BLEND_POOL = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8")).blendTestnetPool;
const RESEARCH = liquidationStats(readFileSync(join(ROOT, "research", "blend_mainnet_liquidations.csv"), "utf8"));
const S7 = 10_000_000n;
const DEMO_STRESS = stressTest({ collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, reservePusd: 400n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 });
const price7 = (v) => `$${(Number(v) / 1e7).toFixed(7).replace(/0+$/, "").replace(/\.$/, "")}`;

/** The idle page: recorded run, research strip, how it works, stress panel. Throws on the first mismatch. */
async function checkIdle(page) {
  const out = {};
  const has = (label, haystack, needle) => {
    if (!haystack.includes(needle)) throw new Error(`idle: ${label} lacks "${needle}":\n${haystack}`);
  };
  const text = (sel) => page.$eval(sel, (el) => el.innerText);
  const button = await text('[data-testid="run"]');
  has("run button", button, "Run it yourself (about 2.5 min)");
  const prot = await text('[data-testid="card-protected"]');
  const twin = await text('[data-testid="card-unprotected"]');
  for (const [label, t] of [["protected card", prot], ["unprotected card", twin]]) has(label, t, `Recorded run, ${EVIDENCE.date.slice(0, 10)}`);
  has("protected card", prot, EVIDENCE.protectedChange.usd);
  has("unprotected card", twin, EVIDENCE.twinChange.usd);
  const links = await page.$$eval('[data-testid^="recorded-"]:not([data-testid="recorded-log"]) a', (as) => as.map((a) => a.href));
  for (const tx of ["rescue", "auction", "fill"]) if (!links.includes(EVIDENCE.txs[tx].url)) throw new Error(`idle: no ${tx} tx link ${EVIDENCE.txs[tx].url} in ${links.join(", ")}`);
  out.cards = { protected: prot, unprotected: twin, links };
  // The event log shows the same recorded run, tagged the same way, with its three transactions.
  const log = await text('[data-testid="log"]');
  has("event log", log, `Recorded run, ${EVIDENCE.date.slice(0, 10)}`);
  const logLinks = await page.$$eval('[data-testid="recorded-log"] a', (as) => as.map((a) => a.href));
  for (const tx of ["rescue", "auction", "fill"]) if (!logLinks.includes(EVIDENCE.txs[tx].url)) throw new Error(`idle: event log has no ${tx} tx link ${EVIDENCE.txs[tx].url}`);
  out.log = log;

  const why = await text('[data-testid="why"]');
  has("why strip", why, String(RESEARCH.all.fills));
  has("why table, median k", await text('[data-testid="why-median"]'), String(RESEARCH.all.medianK));
  has("why table, share", await text('[data-testid="why-share"]'), `${RESEARCH.all.shareAtOrPast200}%`);
  const windowRow = await text('[data-testid="why-window"]');
  for (const v of [String(RESEARCH.window.fills), String(RESEARCH.window.medianK), `${RESEARCH.window.shareAtOrPast200}%`]) has("why table, Feb 2026 row", windowRow, v);
  has("why strip", why, "research/README.md");
  // The backtest table, summed from research/backtest_fills.csv at build time.
  has("backtest table", await text('[data-testid="backtest-table"]'), "Feb 2026 window (YieldBlox exploit)");
  has("why table, Feb 2026 row", windowRow, "Feb 2026 window (YieldBlox exploit)");
  out.why = why;
  out.how = await text('[data-testid="how"]');
  has("how it works", out.how, "Rescue delegate");

  const first = await text('[data-testid="stress-first"]');
  has("stress first rescue", first, price7(DEMO_STRESS.firstRescuePrice));
  const count = await text('[data-testid="stress-count"]');
  has("stress count", count, `${DEMO_STRESS.sent.length}`);
  has("stress count", count, "the last one spends the reserve");
  const skipped = DEMO_STRESS.rescues.length - DEMO_STRESS.sent.length;
  if (skipped > 0) has("stress count", count, `${skipped} no keeper will send`);
  const liq = await text('[data-testid="stress-liq"]');
  has("stress liquidation", liq, price7(DEMO_STRESS.liquidationPrice));
  has("stress liquidation", liq, price7(DEMO_STRESS.liquidationPriceWithout));
  const rows = await page.$$eval('[data-testid="stress-table"] tbody tr', (trs) => trs.length);
  if (rows !== DEMO_STRESS.rescues.length) throw new Error(`idle: stress table has ${rows} rows, the model ${DEMO_STRESS.rescues.length}`);
  // Move the slider to just below the second rescue: two rescues done, HF back at the target.
  const p2 = DEMO_STRESS.rescues[1].price;
  await page.$eval(
    '[data-testid="stress-slider"]',
    (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    String(p2),
  );
  const at = await text('[data-testid="stress-at"]');
  has("stress slider readout", at, price7(p2));
  has("stress slider readout", at, "2 rescues done");
  out.stress = { first, liq, rows, at };
  // "What is real here" names the rescue on Blend's own TestnetV2 pool (npm run drill:blend-pool).
  if (BLEND_POOL?.drill) {
    const line = await page.$eval('[data-testid="blend-pool-line"]', (el) => ({ text: el.innerText, href: el.querySelector("a")?.getAttribute("href") ?? "" }));
    has("blend pool line", line.text, "Also works on Blend's own testnet pool.");
    has("blend pool link", line.href, BLEND_POOL.drill.rescue);
    out.blendPool = line;
  }

  mkdirSync(dirname(IDLE_SHOT), { recursive: true });
  await page.screenshot({ path: IDLE_SHOT, fullPage: true });
  const panel = await page.$('[data-testid="stress"]');
  await panel.screenshot({ path: STRESS_SHOT });
  console.log(`idle checks passed; screenshots: ${IDLE_SHOT}, ${STRESS_SHOT}`);
  return out;
}

// With E2E_URL there is no local server: the page under test is the deployed one.
const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const url = process.env.E2E_URL ?? server.resolvedUrls.local[0];
console.log(server ? `serving ${url}` : `testing deployed site ${url}`);

// Each instance gets its own fresh Chrome profile, and a launch that dies at
// start-up (seen when two instances start Chrome at the same moment) is tried
// again, up to 3 times.
const profile = mkdtempSync(join(tmpdir(), `parachute-e2e-${PORT}-`));
async function launch() {
  for (let attempt = 1; ; attempt++) {
    try {
      // waitForFunction below is one CDP call that stays open for the whole run,
      // so the protocol timeout (puppeteer's default is 180 s) must outlast RUN_TIMEOUT_MS.
      return await puppeteer.launch({
        executablePath: CHROME,
        headless: true,
        userDataDir: profile,
        protocolTimeout: RUN_TIMEOUT_MS + 60_000,
        defaultViewport: WIDTH ? { width: WIDTH, height: 844, isMobile: true, hasTouch: true } : { width: 1366, height: 900 },
      });
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log(`chrome launch failed (${String(e?.message ?? e).split("\n")[0]}), try ${attempt + 1} of 3 in 2 s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
const browser = await launch();
const report = { url, width: WIDTH ?? 1366, runs: [], overflow: [] };

/** With E2E_WIDTH: records what sticks out past the screen edge at this point. */
async function checkWidth(page, where) {
  if (!WIDTH) return;
  const r = await overflowReport(page);
  if (r.scrollWidth <= WIDTH && !r.offenders.length) return;
  const key = r.offenders.join("|");
  if (report.overflow.some((o) => o.key === key)) return;
  report.overflow.push({ where, key, scrollWidth: r.scrollWidth, offenders: r.offenders });
  console.log(`OVERFLOW at ${WIDTH} px, ${where}: page ${r.scrollWidth} px wide\n  ${r.offenders.join("\n  ")}`);
}
let failed = false;

try {
  for (let i = 1; i <= RUNS; i++) {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    page.on("requestfailed", (r) => consoleErrors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText ?? ""}`));

    await page.goto(url, { waitUntil: "networkidle0" });
    if (i === 1) {
      try {
        report.idle = await checkIdle(page);
      } catch (e) {
        failed = true;
        report.idle = { error: String(e?.message ?? e) };
        console.log(`IDLE CHECK FAILED: ${report.idle.error}`);
      }
    }
    await checkWidth(page, `run ${i} idle`);
    await page.click('[data-testid="run"]');
    const t0 = Date.now();
    if (i === 1) {
      // Pressing the button clears the recorded cards and plays live.
      await page.waitForFunction(() => !document.querySelector('[data-testid="recorded"]'), { timeout: 10_000 }).catch(() => {
        failed = true;
        consoleErrors.push("e2e: the recorded cards did not clear when the run started");
      });
    }
    // Watch for the waiting message while the run is in progress.
    let sawWaiting = null;
    let tick = 0;
    const watcher = setInterval(async () => {
      try {
        const w = await page.$eval('[data-testid="waiting"]', (el) => el.textContent).catch(() => null);
        if (w && !sawWaiting) sawWaiting = w;
        if (tick % 5 === 0) await checkWidth(page, `run ${i} at ${Math.round((Date.now() - t0) / 1000)} s`);
        if (++tick % 15 === 0) {
          const last = await page.$$eval('[data-testid="log"] li .text', (els) => els.at(-1)?.textContent ?? "").catch((e) => `? ${e.message}`);
          console.log(`  [run ${i}, ${Math.round((Date.now() - t0) / 1000)} s] ${w ? w.split(".")[0] : last.slice(0, 110)}`);
        }
      } catch {}
    }, 1000);
    let timedOut = false;
    try {
      await page.waitForFunction(() => ["done", "error"].includes(document.body.dataset.status ?? ""), { timeout: RUN_TIMEOUT_MS, polling: 500 });
    } catch (e) {
      // Record the run as failed and keep going, so the browser is always closed below.
      timedOut = true;
      consoleErrors.push(`e2e: run did not finish: ${String(e?.message ?? e).split("\n")[0]}`);
    } finally {
      clearInterval(watcher);
    }
    const seconds = (Date.now() - t0) / 1000;
    await checkWidth(page, `run ${i} end`);
    const status = timedOut ? "timeout" : await page.evaluate(() => document.body.dataset.status);
    const log = await page.$$eval('[data-testid="log"] li', (lis) =>
      lis.map((li) => ({
        kind: li.className,
        text: li.querySelector(".text")?.textContent ?? "",
        tx: li.querySelector("a.txlink")?.getAttribute("href") ?? null,
      })),
    );
    const result = await page.$eval('[data-testid="result"]', (el) => el.innerText);
    const keeper = await page.$eval('[data-testid="keeper"]', (el) => el.innerText);
    const waitLine = log.find((l) => l.text.startsWith("Another visitor is running the crash"))?.text ?? null;
    const freed = log.map((l) => /The oracle is free after (\d+) s of waiting/.exec(l.text)).find(Boolean);
    const waitedSeconds = freed ? Number(freed[1]) : 0;
    report.runs.push({ run: i, status, seconds, waitedSeconds, waitLine, waitingShown: sawWaiting, log, result, keeper, consoleErrors });
    console.log(
      `run ${i}: ${status} in ${seconds.toFixed(1)} s (waited ${waitedSeconds} s for the oracle lock${waitLine ? `, showed "${waitLine.split(".")[0]}"` : ""}), ${log.filter((l) => l.tx).length} txs, ${consoleErrors.length} console errors`,
    );
    if (status !== "done" || consoleErrors.length) failed = true;

    if (i === RUNS) {
      const out = SCREENSHOT;
      mkdirSync(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: true });
      console.log(`screenshot: ${out}`);
    }
    await page.close();
  }
} finally {
  // Never leave a headless Chrome running a half-finished demo (it would keep the oracle lock).
  await browser.close().catch(() => browser.process()?.kill("SIGKILL"));
  if (server) await new Promise((r) => server.httpServer.close(r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}

if (report.overflow.length) {
  failed = true;
  console.log(`overflow at ${WIDTH} px: ${report.overflow.map((o) => o.where).join(", ")}`);
}
const outJson = process.env.E2E_REPORT;
if (outJson) writeFileSync(fromCaller(outJson), JSON.stringify(report, null, 2));
for (const r of report.runs) {
  console.log(`\n=== run ${r.run}: ${r.status}, ${r.seconds.toFixed(1)} s`);
  for (const l of r.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
  console.log(`  result:\n    ${r.result.replace(/\n+/g, "\n    ")}`);
  console.log(`  console errors: ${r.consoleErrors.length ? r.consoleErrors.join(" | ") : "none"}`);
}
process.exit(failed ? 1 : 0);
