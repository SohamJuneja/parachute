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
- The demo oracle is shared by every visitor, so a run takes the oracle's lock (40 ledgers, about 200 s) once its keys are funded, renews it before each step and releases it at the end or when a step fails. While the lock is held only its holder can set prices. A second visitor sees "Another visitor is running the crash, about Ns left", the page polls every 5 s and starts by itself when the lock frees. A tab closed mid-run frees the oracle when its lock expires, within 40 ledgers. The lock has no queue: with several visitors waiting, the first to poll after a release goes next.
- Transient RPC failures (timeouts, rate limits, TRY_AGAIN_LATER, a transaction not yet found while polling) are retried up to 3 times with backoff and shown in the event log; contract errors are never retried and are shown by name.
- The unprotected loan's fill is projected with the auction mirror; `npm run demo:full` performs a real one (about 17 minutes) and writes its tx hashes, k at the fill and both equity changes to `docs/evidence.json`. The "Realised in our full run" line and its fill link are read from that file at build time, and say "on an earlier deployment" if its pool is not the current one.
- `e2e/run.mjs` uses `puppeteer-core` with the installed Chrome (`CHROME_PATH` to override). `E2E_URL` tests a deployed site instead of serving `web/dist` (for example `E2E_URL=https://sohamjuneja.github.io/parachute/`). `E2E_PORT` (default 4173) lets several local instances run side by side; `E2E_SCREENSHOT` and `E2E_REPORT` choose where the screenshot and the JSON report go.

GitHub Pages: `.github/workflows/pages.yml` builds `web/` on every push to `main` with `BASE_PATH=/<repo>/`. Pages on a free plan needs a public repository, and Settings > Pages > Source must be "GitHub Actions".
