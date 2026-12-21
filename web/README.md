# Parachute web demo

A static page that runs the whole crash-and-recover demo in the browser, on Stellar testnet, with no setup: the visitor is the keeper.

```
npm install
npm run web:dev       # http://localhost:5173/parachute/
npm run web:build     # static site in web/dist
npm run web:e2e       # build first; runs the flow twice in local Chrome, saves docs/screenshot-final.png
```

- The browser generates four throwaway keys (two loan owners, the keeper, a price setter) and funds them with friendbot. Nothing is stored.
- Contract IDs come from `deployments/testnet.json` at build time. It holds public data only; no secret is in `web/`.
- The rescue, health, equity, price and auction-mirror code is `packages/core`, the same code the CLI (`keeper/`, `scripts/`) runs.
- The demo oracle is shared by every visitor. Before each step the page re-sets the price it expects, reads it back, and re-sets once if another run moved it. A step can still see another visitor's price mid-step.
- The unprotected loan's fill is projected with the auction mirror; `npm run demo:full` performs a real one (about 15 minutes).
- `e2e/run.mjs` uses `puppeteer-core` with the installed Chrome (`CHROME_PATH` to override).

GitHub Pages: `.github/workflows/pages.yml` builds `web/` on every push to `main` with `BASE_PATH=/<repo>/`. Pages on a free plan needs a public repository, and Settings > Pages > Source must be "GitHub Actions".
