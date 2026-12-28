// Narrow-screen check of both pages, idle state, in the local Chrome.
//
//   npm run build -w web && npm run e2e:mobile -w web
//
// Opens the demo page, /protect/ and /break/ at E2E_WIDTH (default 390 px, a
// common phone width) and fails if a page scrolls sideways, if any element
// sticks out past the right edge of the screen without a scrolling parent to
// hold it, or if parts of a /break/ row overlap. For that, every /break/ row is
// given the longest result tag the page can show (HEADLINE_TAGS in
// packages/core/src/attacks.ts) and its "Try again" button, as after a run,
// without sending anything. It lists each offender (tag, class, test id, how far it overflows)
// and saves a full-page screenshot of each page to E2E_SHOTS (default: the
// system temp folder). No transactions are sent. E2E_URL, E2E_PORT,
// CHROME_PATH as in run.mjs. The live flows run at a narrow width too:
// E2E_WIDTH=390 npm run e2e -w web, and the same for e2e:protect.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";
import { HEADLINE_TAGS } from "../../packages/core/src/attacks.ts";
import { overflowReport, overlapReport } from "./overflow.mjs";

const LONGEST_TAG = [...HEADLINE_TAGS].sort((a, b) => b.length - a.length)[0];
/** /break/ as after a run whose results all carry the longest tag: what must not overlap. */
const breakAfterRun = async (page) => {
  await page.evaluate((tag) => {
    for (const body of document.querySelectorAll("tbody.attack")) {
      body.classList.add("unexpected");
      const id = body.getAttribute("data-testid").replace(/^attack-/, "");
      body.querySelector(".said").innerHTML = `<span class="mono" data-testid="got-${id}">RescueError::ArmConsumed (203)</span>`;
      body.querySelector(".verdict").innerHTML = `<span class="brk-tag" data-testid="tag-${id}">${tag}</span>`;
      body.querySelector(".run button").textContent = "Try again";
    }
  }, LONGEST_TAG);
  return overlapReport(page, ".brk-row", [".brk-toggle", '[data-testid^="got-"]', '[data-testid^="tag-"]', '[data-testid^="try-"]']);
};

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.E2E_PORT ?? 4175);
const WIDTH = Number(process.env.E2E_WIDTH ?? 390);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SHOTS = process.env.E2E_SHOTS ? fromCaller(process.env.E2E_SHOTS) : mkdtempSync(join(tmpdir(), "parachute-mobile-"));

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = process.env.E2E_URL ?? server.resolvedUrls.local[0];
const profile = mkdtempSync(join(tmpdir(), `parachute-mobile-e2e-${PORT}-`));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: profile, defaultViewport: { width: WIDTH, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } });
let failed = false;
try {
  mkdirSync(SHOTS, { recursive: true });
  for (const [name, path, ready, prepare] of [
    ["demo", "", '[data-testid="stress-table"]'],
    ["protect", "protect/", "main, .page, #root > *"],
    ["break", "break/", '[data-testid^="try-"]', breakAfterRun],
  ]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(new URL(path, base).href, { waitUntil: "networkidle0", timeout: 60_000 });
    await page.waitForSelector(ready, { timeout: 30_000 });
    const overlaps = prepare ? await prepare(page) : [];
    const r = await overflowReport(page);
    const shot = join(SHOTS, `mobile-${name}-${WIDTH}.png`);
    await page.screenshot({ path: shot, fullPage: true });
    console.log(`${name} at ${WIDTH} px: page ${r.scrollWidth} px wide, ${r.offenders.length} overflowing element(s); ${shot}`);
    for (const o of r.offenders) console.log(`  ${o}`);
    if (r.scrollWidth > WIDTH || r.offenders.length) failed = true;
    if (prepare) console.log(`  rows with the tag "${LONGEST_TAG}": ${overlaps.length} overlap(s)`);
    for (const o of overlaps) console.log(`  overlap: ${o}`);
    if (overlaps.length) failed = true;
    if (errors.length) {
      console.log(`  page errors: ${errors.join(" | ")}`);
      failed = true;
    }
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise((r) => server.httpServer.close(r));
  rmSync(profile, { recursive: true, force: true });
}
console.log(failed ? "MOBILE CHECK FAILED" : "mobile check passed");
process.exit(failed ? 1 : 0);
