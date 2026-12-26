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

// GitHub Pages serves the repo at /<repo>/ (github.com/SohamJuneja/parachute).
// BASE_PATH overrides it, e.g. BASE_PATH=/ for a custom domain.
// Three pages: the crash demo (index.html), /protect/ (protect/index.html) and
// /break/ (break/index.html), real directories so GitHub Pages serves them
// without SPA routing.
export default defineConfig({
  base: process.env.BASE_PATH ?? "/parachute/",
  plugins: [react(), research()],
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
