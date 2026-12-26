// Records docs/demo.gif from a live run of the demo page on testnet.
//
//   npm run build -w web && npm run gif -w web
//
// Serves web/dist (or E2E_URL), presses "Run it yourself" in the local Chrome
// through puppeteer-core, and saves a frame every FRAME_MS while the run plays
// (price strip, both cards, the keeper panel and the result banner). Then
// ffmpeg (FFMPEG: the exe or its folder; else ffmpeg on PATH) speeds the run up to about RUN_SECONDS,
// holds the result banner for HOLD_SECONDS, and writes a GIF with a palette
// built from the frames. Opening the loans plays faster than the crash
// (OPENING_WEIGHT), and time spent waiting behind another run's oracle lock is
// left out. The page gets a small corner badge with the real elapsed time (and
// any wait), so the speed-up is visible. Fails if the run does not finish
// "done" or the GIF is over 5 MB. E2E_PORT, CHROME_PATH as in run.mjs;
// GIF_OUT for another output path. The frames are deleted only after a GIF is
// written; GIF_FRAMES=<that folder> encodes them again without a new run.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { preview } from "vite";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
// FFMPEG may name the executable or the folder it is in (some installs set FFMPEG=C:\ffmpeg\bin).
const FF_ENV = process.env.FFMPEG;
const FFMPEG = !FF_ENV ? "ffmpeg" : existsSync(FF_ENV) && statSync(FF_ENV).isDirectory() ? join(FF_ENV, "ffmpeg") : FF_ENV;
const PORT = Number(process.env.E2E_PORT ?? 4176);
const fromCaller = (p) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const OUT = process.env.GIF_OUT ? fromCaller(process.env.GIF_OUT) : join(ROOT, "docs", "demo.gif");
const WIDTH = 1280;
const HEIGHT = 1000;
const FRAME_MS = 500;
const RUN_SECONDS = 10.5;
const HOLD_SECONDS = 2.5;
// Opening the loans is slow and shows empty cards, so its frames play at this share of the speed of the rest.
const OPENING_WEIGHT = 0.3;
const OUT_FPS = 10;
const GIF_WIDTH = 760;
const MAX_BYTES = 5 * 1024 * 1024;

/** Plays one live run and saves its frames and meta.json into `frames`. */
async function record(frames) {
  const server = process.env.E2E_URL ? null : await preview({ root: WEB, preview: { port: PORT, strictPort: true } });
  const url = process.env.E2E_URL ?? server.resolvedUrls.local[0];
  const profile = mkdtempSync(join(tmpdir(), `parachute-gif-chrome-${PORT}-`));
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: profile, protocolTimeout: 20 * 60_000, defaultViewport: { width: WIDTH, height: HEIGHT } });
  // phase[i]: how many steps were done when frame i was taken (0 = still opening the loans).
  const meta = { url, status: "?", cropHeight: 0, seconds: 0, frames: 0, phase: [] };
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "networkidle0" });
    // Keep the hero (the altimeter and its controls) at the top of the frame; report how far down the result section ends.
    const frame = () =>
      page.evaluate(() => {
        const strip = document.querySelector(".hero");
        // 44 px above the hero leaves room for the clock badge.
        window.scrollTo(0, strip.getBoundingClientRect().top + window.scrollY - 44);
        const result = document.querySelector('[data-testid="result"]').getBoundingClientRect();
        return { bottom: Math.ceil(result.bottom + 12), status: document.body.dataset.status ?? "", done: Number(document.body.dataset.done ?? 0) };
      });
    // A band in the page colour over the 44 px above the hero (it hides the end of the section above), with the clock at its right.
    await page.evaluate(() => {
      const band = document.createElement("div");
      band.style.cssText = "position:fixed;left:0;right:0;top:0;height:38px;z-index:9;background:#e9eef3;display:flex;justify-content:flex-end;align-items:center;padding-right:14px";
      const b = document.createElement("div");
      b.id = "gif-clock";
      b.style.cssText = "padding:4px 10px;border-radius:6px;background:#ffffff;border:1.5px solid #14243b;color:#14243b;font:12px ui-monospace,Consolas,monospace";
      band.appendChild(b);
      document.body.appendChild(band);
    });
    const shot = async () => {
      const f = await frame();
      meta.cropHeight = Math.min(HEIGHT, Math.max(meta.cropHeight, f.bottom));
      meta.phase.push(f.done);
      await page.screenshot({ path: join(frames, `f${String(meta.frames++).padStart(5, "0")}.png`) });
      return f;
    };
    await page.click('[data-testid="run"]');
    const t0 = Date.now();
    // While another run holds the shared oracle lock the page only says so: those
    // frames are left out, and the clock counts the run itself and names the wait.
    let waitedMs = 0;
    let last = t0;
    const mmss = (ms) => `${Math.floor(ms / 60_000)}:${String(Math.round(ms / 1000) % 60).padStart(2, "0")}`;
    for (;;) {
      const now = Date.now();
      const waiting = await page.$('[data-testid="waiting"]');
      if (waiting) waitedMs += now - last;
      last = now;
      if (waiting) {
        await new Promise((r) => setTimeout(r, FRAME_MS));
        continue;
      }
      await page.evaluate((t) => {
        document.getElementById("gif-clock").textContent = t;
      }, `live on testnet, ${mmss(now - t0 - waitedMs)} real time${waitedMs > 0 ? ` (after ${mmss(waitedMs)} waiting for the shared oracle)` : ""}, sped up`);
      const f = await shot();
      if (f.status === "done" || f.status === "error") {
        meta.status = f.status;
        break;
      }
      if (Date.now() - t0 > 15 * 60_000) throw new Error("the run did not finish in 15 minutes");
      await new Promise((r) => setTimeout(r, FRAME_MS));
    }
    meta.seconds = (Date.now() - t0 - waitedMs) / 1000;
    meta.waitedSeconds = waitedMs / 1000;
    // One more frame once the result banner has rendered.
    await new Promise((r) => setTimeout(r, 1000));
    await shot();
  } finally {
    await browser.close().catch(() => browser.process()?.kill("SIGKILL"));
    if (server) await new Promise((r) => server.httpServer.close(r));
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    writeFileSync(join(frames, "meta.json"), JSON.stringify(meta, null, 2));
  }
  console.log(`run ${meta.status} in ${meta.seconds.toFixed(0)} s, ${meta.frames} frames, crop height ${meta.cropHeight}; frames in ${frames}`);
  return meta;
}

/** Plays the run frames fast, holds the last one, and writes the GIF. */
function encode(frames, meta) {
  const names = readdirSync(frames)
    .filter((f) => /^f\d+\.png$/.test(f))
    .sort();
  // Every frame but the last shares RUN_SECONDS, weighted by phase.
  const weight = (i) => ((meta.phase?.[i] ?? 1) === 0 ? OPENING_WEIGHT : 1);
  const total = names.slice(0, -1).reduce((a, _f, i) => a + weight(i), 0);
  const per = (i) => (RUN_SECONDS * weight(i)) / total;
  const entry = (f, d) => `file '${join(frames, f).replace(/\\/g, "/")}'\nduration ${d.toFixed(4)}`;
  // The last frame is listed twice: ffmpeg (7.x, measured) plays the final entry for as long as the one before it, so each gets half the hold.
  const list = names.map((f, i) => entry(f, i === names.length - 1 ? HOLD_SECONDS / 2 : per(i)));
  list.push(entry(names.at(-1), HOLD_SECONDS / 2));
  writeFileSync(join(frames, "list.txt"), `${list.join("\n")}\n`);
  const vf = `crop=${WIDTH}:${meta.cropHeight}:0:0,fps=${OUT_FPS},scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`;
  mkdirSync(dirname(OUT), { recursive: true });
  const ff = spawnSync(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(frames, "list.txt"), "-vf", vf, "-loop", "0", OUT], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ff.status !== 0) throw new Error(`ffmpeg failed (status ${ff.status}, signal ${ff.signal}, ${ff.error?.message ?? "no spawn error"}): ${ff.stderr}; frames kept in ${frames}`);
  const bytes = statSync(OUT).size;
  const probe = spawnSync(FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1"), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", OUT], { encoding: "utf8" });
  console.log(`${OUT}: ${(bytes / 1024 / 1024).toFixed(2)} MB, ${Number(probe.stdout).toFixed(1)} s, from a ${meta.seconds.toFixed(0)} s run (about ${(meta.seconds / RUN_SECONDS).toFixed(0)}x)`);
  return bytes;
}

const reuse = process.env.GIF_FRAMES ? fromCaller(process.env.GIF_FRAMES) : null;
const frames = reuse ?? mkdtempSync(join(tmpdir(), "parachute-gif-"));
const meta = reuse ? JSON.parse(readFileSync(join(frames, "meta.json"), "utf8")) : await record(frames);
if (meta.status !== "done") {
  console.log(`the run ended "${meta.status}", no GIF written; frames kept in ${frames}`);
  process.exit(1);
}
const bytes = encode(frames, meta);
if (bytes > MAX_BYTES) {
  console.log(`over 5 MB; frames kept in ${frames}`);
  process.exit(1);
}
if (!reuse) rmSync(frames, { recursive: true, force: true });
