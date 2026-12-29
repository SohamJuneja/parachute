// End-to-end check of /break/ ("Try to break it") against testnet, in the local Chrome.
//
//   npm run build -w web && npm run e2e:break -w web
//   E2E_WIDTH=390 npm run e2e:break -w web      (phone width, also fails on sideways overflow)
//
// Serves web/dist (or E2E_URL). Checks the landing page and /protect/ link to
// /break/, then on /break/: the honest line, makes the attacker key
// (friendbot), runs every attack and checks each one is refused with the
// error the contract tests prove, that the simulation's diagnostic events
// show it from the expected contract, and that the result, opened with a
// click, names that test by file:line. Exits non-zero on any miss or console error. Saves
// docs/screenshot-break.png (E2E_SCREENSHOT); a failed run's screenshot goes to
// E2E_SCREENSHOT or a temp folder, never docs/. E2E_PORT, CHROME_PATH as in run.mjs.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
const WIDTH = process.env.E2E_WIDTH ? Number(process.env.E2E_WIDTH) : null;
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const SCREENSHOT = process.env.E2E_SCREENSHOT ? fromCaller(process.env.E2E_SCREENSHOT) : join(ROOT, "docs", WIDTH ? "screenshot-break-phone.png" : "screenshot-break.png");
const HONEST = "These are simulations against the live contracts, so nothing is spent and every refusal is what the chain would return.";

// What each attack must show, from the tests (packages/core/src/attacks.ts
// cites the lines): the headline error, the diagnostic-events line under
// "Chain said" (the contract that raised it and its code), and the test.
const GUARD = /raised by the guard CA6P\.\.\.3KDK\.$/;
const DELEGATE = (n) => new RegExp(`\\(${n}\\) raised by the rescue delegate CC55\\.\\.\\.R2JV inside __check_auth; the host then failed authentication for C[A-Z2-7]{3}\\.\\.\\.[A-Z2-7]{4} with Error\\(Contract, #${n}\\)\\.$`);
const OZ = (n, which) => new RegExp(`\\(${n}\\) raised by the ${which} OpenZeppelin target C[A-Z2-7]{3}\\.\\.\\.[A-Z2-7]{4} inside __check_auth; the host then failed authentication for C[A-Z2-7]{3}\\.\\.\\.[A-Z2-7]{4} with Error\\(Contract, #${n}\\)\\.$`);
const POLICY = (n) => new RegExp(`\\(${n}\\) raised by the Parachute policy C[A-Z2-7]{3}\\.\\.\\.[A-Z2-7]{4} inside __check_auth; the host then failed authentication for C[A-Z2-7]{3}\\.\\.\\.[A-Z2-7]{4} with Error\\(Contract, #${n}\\)\\.$`);
const EXPECT = {
  1: [/^GuardError::HfAboveTrigger \(302\)$/, GUARD, ["rescue_auth.rs:123"]],
  2: [/^GuardError::FeeAboveBound \(316\)$/, GUARD, ["rescue_auth.rs:143-149"]],
  3: [/^GuardError::AboveNeeded \(312\)$/, GUARD, ["rescue_auth.rs:140-149"]],
  "4a": [/^RescueError::WrongParties \(206\)$/, DELEGATE(206), ["rescue_auth.rs:849-855"]],
  "4b": [/^RescueError::NotArmed \(201\)$/, DELEGATE(201), ["rescue_auth.rs:857-862"]],
  "5a": [/^RescueError::NotArmed \(201\)$/, DELEGATE(201), ["rescue_auth.rs:864-871"]],
  "5b": [/^RescueError::NotArmed \(201\)$/, DELEGATE(201), ["rescue_auth.rs:873-880"]],
  "6a": [/^RescueError::NotArmed \(201\)$/, DELEGATE(201), ["rescue_auth.rs:153-159"]],
  // a replay of the newest rescue: stale while its arm is still stored (properties.rs), else no arm (the expired-arm test)
  "6b": [/^RescueError::(ArmStale \(202\)|NotArmed \(201\)|ArmConsumed \(203\))$/, /\((202|201|203)\) raised by the rescue delegate CC55\.\.\.R2JV inside __check_auth/, ["properties.rs:365-373", "rescue_auth.rs:901-911", "rescue_auth.rs:226-232"]],
  7: [/^AccountError::Paused \(103\)$/, /AccountError::Paused \(103\) raised by the paused target account CACX\.\.\.AQXF inside __check_auth/, ["rescue_auth.rs:702-718"]],
  "8a": [/^Error\(Auth, InvalidAction\)$/, /no contract error; inside the account's __check_auth the host reports "Unauthorized function call for address" for GBEV\.\.\.FPA2 \(the account's owner\)\.$/, ["account/src/test.rs:359-370"]],
  "8b": [/^RescueError::WrongRoot \(205\)$/, DELEGATE(205), ["rescue_auth.rs:732-752"]],
  // OpenZeppelin smart accounts: OZ's own refusals from the target account, the policy's from the policy
  "9a": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "healthy"), ["oz_account.rs:395-398"]],
  "9b": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "healthy"), ["oz_account.rs:699-703"]],
  "9c": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "healthy"), ["oz_account.rs:356-360"]],
  "9d": [/^SmartAccountError::ContextRuleNotFound \(3000\)$/, OZ(3000, "healthy"), ["oz_account.rs:390-393"]],
  10: [/^SmartAccountError::UnauthorizedSigner \(3016\)$/, OZ(3016, "healthy"), ["oz_account.rs:706-709"]],
  "11a": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "healthy"), ["oz_account.rs:712-715"]],
  "11b": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "healthy"), ["oz_account.rs:718-722"]],
  "11c": [/^SmartAccountError::UnvalidatedContext \(3002\)$/, OZ(3002, "paused"), ["oz_account.rs:725-731"]],
  "12a": [/^PolicyError::NotArmed \(702\)$/, POLICY(702), ["oz_account.rs:350-353"]],
  "12b": [/^PolicyError::NotArmed \(702\)$/, POLICY(702), ["oz_account.rs:746-751"]],
  // the newest OZ rescue replayed: stale while its arm is stored, else no arm, or in its own ledger the used repay
  "12c": [/^PolicyError::(ArmStale \(703\)|NotArmed \(702\)|RepayUsed \(711\))$/, /\((703|702|711)\) raised by the Parachute policy C[A-Z2-7]{3}\.\.\.[A-Z2-7]{4} inside __check_auth/, ["oz_account.rs:377-383", "oz_account.rs:805-814", "oz_account.rs:300-304"]],
  13: [/^PolicyError::Paused \(722\)$/, POLICY(722), ["oz_account.rs:830-835"]],
};
/** Which of an attack's refs the code shown must cite (the first ref otherwise). */
const REF_BY_CODE = { "6b": { 202: 0, 201: 1, 203: 2 }, "12c": { 703: 0, 702: 1, 711: 2 } };

const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
const base = process.env.E2E_URL ?? server.resolvedUrls.local[0];
console.log(server ? `serving ${base}` : `testing deployed site ${base}`);

const profile = mkdtempSync(join(tmpdir(), `parachute-break-e2e-${PORT}-`));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  defaultViewport: WIDTH ? { width: WIDTH, height: 844, isMobile: true, hasTouch: true } : { width: 1366, height: 900 },
});
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
const consoleErrors = [];
const overflow = [];
let failed = false;
const fail = (m) => {
  failed = true;
  console.error(`FAIL: ${m}`);
};

const page = await browser.newPage();
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
  else if (m.text().startsWith("[break]")) console.log(`  page: ${m.text()}`);
});
page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));

async function checkWidth(where) {
  if (!WIDTH) return;
  const r = await overflowReport(page);
  if (r.offenders.length || r.scrollWidth > WIDTH) {
    overflow.push({ where, ...r });
    fail(`overflow at ${WIDTH} px on ${where}: scrollWidth ${r.scrollWidth}\n  ${r.offenders.join("\n  ")}`);
  }
}

try {
  const breakUrl = new URL("break/", base).href;
  for (const [where, url] of [["landing", base], ["/protect/", new URL("protect/", base).href]]) {
    await page.goto(url, { waitUntil: "networkidle0" });
    const href = await page.$eval('[data-testid="break-link"]', (a) => a.href).catch(() => null);
    if (href !== breakUrl) fail(`${where} links to ${href}, not ${breakUrl}`);
    else console.log(`[${secs()}] ${where} links to /break/`);
    await checkWidth(where);
  }

  await page.goto(breakUrl, { waitUntil: "networkidle0" });
  const honest = await page.$eval('[data-testid="honest"]', (el) => el.textContent.trim());
  if (honest !== HONEST) fail(`honest line is "${honest}"`);
  await checkWidth("/break/ before running");

  await page.click('[data-testid="make-attacker"]');
  await page.waitForSelector('[data-testid="attacker"]', { timeout: 60_000 });
  console.log(`[${secs()}] attacker: ${await page.$eval('[data-testid="attacker"] a', (a) => a.href)}`);

  await page.click('[data-testid="run-all"]');
  const ids = ["1", "2", "3", "4a", "4b", "5a", "5b", "6a", "6b", "7", "8a", "8b", "9a", "9b", "9c", "9d", "10", "11a", "11b", "11c", "12a", "12b", "12c", "13"];
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid^="result-"]').length === n && !document.querySelector('[data-testid="run-all"]').disabled,
    { timeout: 10 * 60_000, polling: 500 },
    ids.length,
  );
  console.log(`[${secs()}] all ${ids.length} attacks ran`);

  for (const id of ids) {
    const [want, events, refs] = EXPECT[id];
    // the details row is collapsed until clicked; open it so its text is on screen
    await page.click(`[data-testid="details-${id}"]`);
    await page.waitForFunction((i) => document.querySelector(`[data-testid="details-${i}"]`).getAttribute("aria-expanded") === "true", {}, id);
    const r = await page.$eval(`[data-testid="result-${id}"]`, (el) => ({
      ok: el.getAttribute("data-ok"),
      tag: el.querySelector(`[data-testid^="tag-"]`)?.textContent.trim() ?? "",
      got: el.querySelector(`[data-testid^="got-"]`)?.textContent.trim() ?? "",
      events: el.querySelector(`[data-testid^="events-"]`)?.textContent.trim() ?? "",
      // the why sentence is shown only for a result that matched
      why: el.querySelector(`[data-testid^="why-"]`)?.textContent.trim() ?? "",
      text: el.innerText,
    }));
    const ref = refs.find((x) => r.text.includes(x));
    // 6b: 202 must cite the stale-arm test, 201 the expired-arm test, 203 the used-arm test; 12c likewise for 703, 702, 711
    const refOk = !REF_BY_CODE[id] ? !!ref : ref === refs[REF_BY_CODE[id][/\((\d+)\)$/.exec(r.got)?.[1]]];
    const good = r.ok === "true" && r.tag === "Refused" && want.test(r.got) && events.test(r.events) && refOk && r.why.length > 0;
    console.log(`  ${good ? "ok  " : "MISS"} ${id.padEnd(3)} ${r.got}  (${ref ?? "no ref"})\n       ${r.events}`);
    if (!good) fail(`attack ${id}: data-ok ${r.ok}, tag "${r.tag}", why "${r.why.slice(0, 60)}", got "${r.got}", events "${r.events}", wanted ${want}, ${events} and ${refs}\n${r.text}`);
    if (id !== "1") await page.click(`[data-testid="details-${id}"]`); // close it again; the screenshot keeps attack 1 open as the example
  }
  const tally = await page.$eval('[data-testid="tally"]', (el) => el.textContent.trim());
  console.log(`  tally: ${tally}`);
  if (tally !== `${ids.length} of ${ids.length} refused with the expected error shown by the chain`) fail(`tally "${tally}"`);
  await checkWidth("/break/ with every result");

  await page.mouse.move(0, 0); // no hover underline in the picture
  mkdirSync(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: true });
  console.log(`screenshot: ${SCREENSHOT}`);
} catch (e) {
  fail(`at ${secs()}: ${e?.message ?? e}`);
  // A failed run's screenshot goes to E2E_SCREENSHOT when it is set, else to a new temp folder; never to docs/.
  const shot = process.env.E2E_SCREENSHOT ? SCREENSHOT : join(mkdtempSync(join(tmpdir(), "parachute-e2e-failed-")), "screenshot-break-failed.png");
  mkdirSync(dirname(shot), { recursive: true });
  await page.screenshot({ path: shot, fullPage: true }).then(() => console.error(`failure screenshot: ${shot}`)).catch(() => undefined);
} finally {
  await browser.close().catch(() => browser.process()?.kill("SIGKILL"));
  if (server) await new Promise((r) => server.httpServer.close(r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}

if (consoleErrors.length) fail(`console errors: ${consoleErrors.join(" | ")}`);
console.log(`\n=== /break e2e at ${WIDTH ?? 1366} px: ${failed ? "FAILED" : "passed"} in ${secs()}`);
process.exit(failed ? 1 : 0);
