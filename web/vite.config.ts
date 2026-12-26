import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { liquidationStats } from "../packages/core/src/liquidation-stats.ts";

// `virtual:research`: the "Why this matters" numbers, computed from the research
// CSV when the site is built (and again in dev when the CSV changes).
const CSV = resolve(import.meta.dirname, "../research/blend_mainnet_liquidations.csv");
function research(): Plugin {
  const id = "\0virtual:research";
  return {
    name: "parachute-research",
    resolveId: (source) => (source === "virtual:research" ? id : null),
    load(source) {
      if (source !== id) return null;
      this.addWatchFile(CSV);
      return `export default ${JSON.stringify(liquidationStats(readFileSync(CSV, "utf8")))};`;
    },
  };
}

// `virtual:backtest`: the backtest table, summed from research/backtest_fills.csv
// (written by `npm run backtest`, research/backtest.md) when the site is built.
const FILLS = resolve(import.meta.dirname, "../research/backtest_fills.csv");
export type BacktestRow = { fills: number; lossUsd: number; fee25Usd: number; fee200Usd: number };
export type Backtest = { all: BacktestRow; feb2026: BacktestRow; first: string; last: string; top5Share: number };
function summarize(csv: string): Backtest {
  const [head, ...lines] = csv.trim().split(/\r?\n/);
  const col = head!.split(",");
  const at = (name: string) => col.indexOf(name);
  const rows = lines.map((l) => l.split(","));
  const sum = (rs: string[][]): BacktestRow => ({
    fills: rs.length,
    lossUsd: rs.reduce((a, r) => a + Number(r[at("loss_usd")]), 0),
    fee25Usd: rs.reduce((a, r) => a + Number(r[at("fee_25bps_usd")]), 0),
    fee200Usd: rs.reduce((a, r) => a + Number(r[at("fee_200bps_usd")]), 0),
  });
  const days = rows.map((r) => r[at("day")]!).sort();
  const losses = rows.map((r) => Number(r[at("loss_usd")])).sort((a, b) => b - a);
  const total = losses.reduce((a, b) => a + b, 0);
  return {
    all: sum(rows),
    feb2026: sum(rows.filter((r) => r[at("feb2026")] === "yes")),
    first: days[0]!,
    last: days.at(-1)!,
    top5Share: (100 * losses.slice(0, 5).reduce((a, b) => a + b, 0)) / total,
  };
}
function backtest(): Plugin {
  const id = "\0virtual:backtest";
  return {
    name: "parachute-backtest",
    resolveId: (source) => (source === "virtual:backtest" ? id : null),
    load(source) {
      if (source !== id) return null;
      this.addWatchFile(FILLS);
      return `export default ${JSON.stringify(summarize(readFileSync(FILLS, "utf8")))};`;
    },
  };
}

// GitHub Pages serves the repo at /<repo>/ (github.com/SohamJuneja/parachute).
// BASE_PATH overrides it, e.g. BASE_PATH=/ for a custom domain.
// Three pages: the crash demo (index.html), /protect/ (protect/index.html) and
// /break/ (break/index.html), real directories so GitHub Pages serves them
// without SPA routing.
export default defineConfig({
  base: process.env.BASE_PATH ?? "/parachute/",
  plugins: [react(), research(), backtest()],
  define: { global: "globalThis" },
  resolve: { alias: { buffer: "buffer/" } },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4096,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        protect: resolve(import.meta.dirname, "protect/index.html"),
        break: resolve(import.meta.dirname, "break/index.html"),
      },
    },
  },
});
