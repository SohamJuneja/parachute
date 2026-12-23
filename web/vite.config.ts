import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// GitHub Pages serves the repo at /<repo>/ (github.com/SohamJuneja/parachute).
// BASE_PATH overrides it, e.g. BASE_PATH=/ for a custom domain.
// Two pages: the crash demo (index.html) and /protect/ (protect/index.html),
// a real directory so GitHub Pages serves /protect/ without SPA routing.
export default defineConfig({
  base: process.env.BASE_PATH ?? "/parachute/",
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: { alias: { buffer: "buffer/" } },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4096,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        protect: resolve(import.meta.dirname, "protect/index.html"),
      },
    },
  },
});
