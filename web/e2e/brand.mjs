// Renders the PNGs made from the logo, in the local Chrome:
//
//   npm run brand -w web
//
// - web/public/apple-touch-icon.png: web/public/logo.svg at 180 x 180.
// - web/public/og.png: the 1200 x 630 link preview, the logo and the tagline in
//   Archivo (the site's font, @fontsource-variable/archivo) on #E9EEF3.
//
// Run it again after changing the logo or the tagline, and commit both PNGs.
// Nothing is sent anywhere. CHROME_PATH as in run.mjs.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = dirname(fileURLToPath(import.meta.url));
const pub = resolve(here, "../public");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const require = createRequire(import.meta.url);
const fontDir = join(dirname(require.resolve("@fontsource-variable/archivo/package.json")), "files");
// The variable file with both axes, weight and width, as tokens.css imports it (wdth.css).
const font = readFileSync(join(fontDir, "archivo-latin-wdth-normal.woff2")).toString("base64");
const logo = readFileSync(join(pub, "logo.svg"), "utf8");

// The tagline in og.png is the demo page's headline (web/src/App.tsx, the <h1>).
const css = `
@font-face { font-family: "Archivo"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 100 900; font-stretch: 62% 125%; }
* { margin: 0; box-sizing: border-box; }
html, body { background: #E9EEF3; }
`;

const icon = `<!doctype html><html><head><style>${css} svg { display: block; width: 180px; height: 180px; }</style></head><body>${logo}</body></html>`;

const og = `<!doctype html><html><head><style>${css}
body { width: 1200px; height: 630px; display: flex; align-items: center; gap: 56px; padding: 0 88px 0 72px; font-family: "Archivo", sans-serif; color: #14243B; }
.logo svg { display: block; width: 380px; height: 380px; }
.text { display: flex; flex-direction: column; gap: 28px; }
.name { font-size: 92px; font-weight: 800; letter-spacing: -0.02em; line-height: 1; }
.tag { font-size: 46px; font-weight: 600; line-height: 1.18; letter-spacing: -0.01em; text-wrap: balance; }
.tag b { color: #D93F00; font-weight: 700; }
.foot { font-size: 26px; font-weight: 500; color: #14243B; opacity: 0.7; }
</style></head><body>
<div class="logo">${logo}</div>
<div class="text">
  <div class="name">Parachute</div>
  <div class="tag">Liquidation hits at the bottom. <b>Parachute repays a little, early.</b></div>
  <div class="foot">Rescues for Blend loans on Stellar</div>
</div>
</body></html>`;

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
try {
  const shot = async (html, width, height, file) => {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const fam = await page.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family));
    if (html.includes("class=\"name\"") && !fam.some((f) => f.includes("Archivo"))) throw new Error("Archivo did not load");
    await page.screenshot({ path: join(pub, file), clip: { x: 0, y: 0, width, height }, omitBackground: false });
    await page.close();
    console.log(`wrote web/public/${file} (${width} x ${height})`);
  };
  await shot(icon, 180, 180, "apple-touch-icon.png");
  await shot(og, 1200, 630, "og.png");
} finally {
  await browser.close();
}
