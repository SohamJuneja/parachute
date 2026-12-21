// End-to-end check of the built site against testnet, in the local Chrome.
//
//   npm run build -w web && npm run e2e -w web [-- runs]
//
// Serves web/dist with Vite's preview server, opens it in Chrome through
// puppeteer-core (CHROME_PATH, or the default Windows install), presses
// "Run the crash" `runs` times back to back (default 2, a fresh page each
// time), and reports per run: the runtime, every log line with its tx link,
// and every console error or page error. The final state of the last run is
// saved to docs/screenshot-final.png at 1366 px wide. Exits non-zero if a run
// fails or the console shows an error.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const RUNS = Number(process.argv[2] ?? 2);
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

const server = await preview({ root: WEB, preview: { port: 4173, strictPort: true } });
const url = server.resolvedUrls.local[0];
console.log(`serving ${url}`);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, defaultViewport: { width: 1366, height: 900 } });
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
    await page.waitForFunction(() => ["done", "error"].includes(document.body.dataset.status ?? ""), { timeout: RUN_TIMEOUT_MS, polling: 500 });
    const seconds = (Date.now() - t0) / 1000;
    const status = await page.evaluate(() => document.body.dataset.status);
    const log = await page.$$eval('[data-testid="log"] li', (lis) =>
      lis.map((li) => ({
        kind: li.className,
        text: li.querySelector(".text")?.textContent ?? "",
        tx: li.querySelector("a.txlink")?.getAttribute("href") ?? null,
      })),
    );
    const result = await page.$eval('[data-testid="result"]', (el) => el.innerText);
    const keeper = await page.$eval('[data-testid="keeper"]', (el) => el.innerText);
    report.runs.push({ run: i, status, seconds, log, result, keeper, consoleErrors });
    console.log(`run ${i}: ${status} in ${seconds.toFixed(1)} s, ${log.filter((l) => l.tx).length} txs, ${consoleErrors.length} console errors`);
    if (status !== "done" || consoleErrors.length) failed = true;

    if (i === RUNS) {
      const out = join(ROOT, "docs", "screenshot-final.png");
      mkdirSync(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: true });
      console.log(`screenshot: ${out}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}

const outJson = process.env.E2E_REPORT;
if (outJson) writeFileSync(outJson, JSON.stringify(report, null, 2));
for (const r of report.runs) {
  console.log(`\n=== run ${r.run}: ${r.status}, ${r.seconds.toFixed(1)} s`);
  for (const l of r.log) console.log(`  [${l.kind}] ${l.text}${l.tx ? `  ${l.tx}` : ""}`);
  console.log(`  result:\n    ${r.result.replace(/\n+/g, "\n    ")}`);
  console.log(`  console errors: ${r.consoleErrors.length ? r.consoleErrors.join(" | ") : "none"}`);
}
process.exit(failed ? 1 : 0);
