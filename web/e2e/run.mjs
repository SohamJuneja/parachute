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
// elsewhere; E2E_REPORT to write the full report as JSON; CHROME_PATH.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const RUNS = Number(process.argv[2] ?? 2);
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
// A run that waits behind another takes about 2 x 140 s; an orphaned lock (a
// closed tab mid-run) adds up to 40 ledgers (200 s) before it expires.
const RUN_TIMEOUT_MS = 15 * 60 * 1000;
const PORT = Number(process.env.E2E_PORT ?? 4173);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error(`E2E_PORT must be a port number, got "${process.env.E2E_PORT}"`);
// Relative paths are taken from where npm was run (INIT_CWD), not from web/,
// which is the working directory of `npm run e2e -w web`.
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", "screenshot-final.png");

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
        defaultViewport: { width: 1366, height: 900 },
      });
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log(`chrome launch failed (${String(e?.message ?? e).split("\n")[0]}), try ${attempt + 1} of 3 in 2 s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
const browser = await launch();
const report = { url, runs: [] };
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
    await page.click('[data-testid="run"]');
    const t0 = Date.now();
    // Watch for the waiting message while the run is in progress.
    let sawWaiting = null;
    let tick = 0;
    const watcher = setInterval(async () => {
      try {
        const w = await page.$eval('[data-testid="waiting"]', (el) => el.textContent).catch(() => null);
        if (w && !sawWaiting) sawWaiting = w;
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

const outJson = process.env.E2E_REPORT;
if (outJson) writeFileSync(fromCaller(outJson), JSON.stringify(report, null, 2));
for (const r of report.runs) {
  console.log(`\n=== run ${r.run}: ${r.status}, ${r.seconds.toFixed(1)} s`);
  for (const l of r.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
  console.log(`  result:\n    ${r.result.replace(/\n+/g, "\n    ")}`);
  console.log(`  console errors: ${r.consoleErrors.length ? r.consoleErrors.join(" | ") : "none"}`);
}
process.exit(failed ? 1 : 0);
