# Parachute web demo

A static page that runs the whole crash-and-recover demo in the browser, on Stellar testnet, with no setup: the visitor is the keeper.

```
npm install
npm run web:dev       # http://localhost:5173/parachute/
npm run web:build     # static site in web/dist
npm run web:e2e       # build first; checks the idle page, runs the flow twice in local Chrome; saves docs/screenshot-idle.png, screenshot-stress.png, screenshot-final.png
npm run web:e2e:protect  # build first; runs /protect end to end with a test key, saves docs/screenshot-protect.png (E2E_ORACLE_SCREENSHOT: the oracle check's two states)
```

- The browser generates four throwaway keys (two loan owners, the keeper, a price setter) and funds them with friendbot. Nothing is stored.
- Contract IDs come from `deployments/testnet.json` at build time. It holds public data only; no secret is in `web/`.
- The rescue, health, equity, price and auction-mirror code is `packages/core`, the same code the CLI (`keeper/`, `scripts/`) runs.
- The demo oracle is shared by every visitor, so a run takes the oracle's lock (40 ledgers, about 200 s) once its keys are funded, renews it before each step and releases it at the end or when a step fails. While the lock is held only its holder can set prices. A second visitor sees "Another visitor is running the crash, about Ns left", the page polls every 5 s and starts by itself when the lock frees. A tab closed mid-run frees the oracle when its lock expires, within 40 ledgers. The lock has no queue: with several visitors waiting, the first to poll after a release goes next.
- Transient RPC failures (timeouts, rate limits, TRY_AGAIN_LATER, a transaction not yet found while polling) are retried up to 3 times with backoff and shown in the event log; contract errors are never retried and are shown by name.
- Before any run the page shows the last recorded full run from `docs/evidence.json` in the cards ("Recorded run, <date>": both equity changes, XLM held, debt, reserve, the rescue, auction and fill tx links). "Run it yourself" clears them and plays live.
- "Why this matters" is computed at build time from `research/blend_mainnet_liquidations.csv` (a Vite virtual module, `virtual:research`, in `vite.config.ts`; the numbers come from `packages/core/src/liquidation-stats.ts`, tested against `research/README.md`).
- The stress test (also under the settings on `/protect`) walks XLM down rescue by rescue with the guard's and Blend's integer math (`packages/core/src/stress.ts`): the price of the first rescue, how many rescues keepers send, the price where Blend could liquidate with and without Parachute, and each rescue's fee. It follows the keeper (the need, or when the cap or the reserve stops short, exactly the most the guard accepts) and the guard (RescueTooSmall 317 for a rescue with no HF gain). A rescue whose fee is worth less than 1.5 times its network fee (0.0030078 XLM, what a rescue cost on testnet) is listed grey as "no keeper will send this" and not applied.
- Keeper economics (`packages/core/src/economics.ts`): before sending, the keeper (CLI, this demo, the /protect drill) values the PUSD fee and the simulated network fee at the oracle's prices and skips the rescue when the fee is under 1.5 times the network fee, logging "skipped: not worth it". `stress.test.ts` pins the demo loan's numbers and `contracts/guard/tests/rescue_auth.rs` replays them on the guard and the Blend pool wasm.
- The unprotected loan's fill is projected with the auction mirror; `npm run demo:full` performs a real one (about 17 minutes) and writes its tx hashes, k at the fill and both equity changes to `docs/evidence.json`. The "Realised in our full run" line and its fill link are read from that file at build time, and say "on an earlier deployment" if its pool is not the current one.
- `e2e/run.mjs` uses `puppeteer-core` with the installed Chrome (`CHROME_PATH` to override). `E2E_URL` tests a deployed site instead of serving `web/dist` (for example `E2E_URL=https://sohamjuneja.github.io/parachute/`). `E2E_PORT` (default 4173) lets several local instances run side by side; `E2E_SCREENSHOT` and `E2E_REPORT` choose where the screenshot and the JSON report go.

## /protect: protect a loan of your own

`/protect/` (linked from the demo page as "Protect a loan of your own") is the real-user flow: connect a wallet through Stellar Wallets Kit, or use a test key, then deploy your own Parachute account, fund it, supply XLM and borrow PUSD, set protection (trigger, target, cap) and manage it from a dashboard with a live HF gauge, the PUSD reserve, pause and resume, withdraw, repay and the rescue history.

- Every action is one transaction and one signature. Before you sign, the page decodes the prepared transaction itself and shows what it calls and every authorization in it.
- The account's owner is your wallet's G address. The account's `__check_auth` calls `owner.require_auth_for_args([payload])`, so the wallet signs only an ordinary transaction (the owner is the transaction source, and its authorization rides on the transaction signature). Varial refuses to sign an address-bound auth entry for an address other than the selected account, so the wallet key cannot sign a contract account's entry directly (stellar/freighter `extension/src/popup/views/SignAuthEntry/index.tsx`; https://developers.stellar.org/docs/build/guides/freighter/sign-auth-entries). `npm run probe:owner-auth` checks this path on testnet.
- Your account's address is derived from your wallet address and a slot number, so the page finds it again from any device.
- The test key lives in this browser's localStorage and is funded with friendbot; friendbot also funds the account. With a wallet you send the account XLM with a payment you sign.
- Rescue history comes from the guard's `rescue` events for your account (topics `"rescue"`, account, keeper; data amount, fee, HF before and after, `auction_cancelled`). The guard publishes one only after a rescue's post-condition holds, so every line is a rescue that landed. RPC keeps about 7 days of events.
- The crash drill moves the shared demo oracle (under its lock, as the demo does) to just below your trigger, runs a keeper rescue, then restores the price. It needs no signature from you.
- `npm run upload:wasm -- account` builds and uploads a contract's wasm and records its hash in `deployments/testnet.json`.

GitHub Pages: `.github/workflows/pages.yml` builds `web/` on every push to `main` with `BASE_PATH=/<repo>/`. Pages on a free plan needs a public repository, and Settings > Pages > Source must be "GitHub Actions".

### If GitHub Actions is down

When Actions runners are not starting (GitHub's status page, https://www.githubstatus.com, shows an Actions incident), the site can be published from a local build to a `gh-pages` branch instead. From the repository root, on an up-to-date `main`, after `npm test`, `npm run typecheck` and `npm run scan:secrets` pass:

```
npm run web:build
touch web/dist/.nojekyll
GIT_INDEX_FILE=.git-pages-index git --work-tree=web/dist add -A -f
tree=$(GIT_INDEX_FILE=.git-pages-index git write-tree); rm .git-pages-index
commit=$(git commit-tree "$tree" -m "Pages from $(git rev-parse --short HEAD), built locally")
git push -f origin "$commit:refs/heads/gh-pages"
gh api -X PUT repos/<owner>/<repo>/pages -f build_type=legacy -f "source[branch]=gh-pages" -f "source[path]=/"
```

`web:build` uses `/parachute/` as the base path, the same as CI. `.nojekyll` stops Pages from running Jekyll on the build. The temporary index commits `web/dist` as the branch's whole tree without switching branches. Pages then serves the branch, and the Actions deploy job fails while it does, because `deploy-pages` needs the source set to "GitHub Actions". Once runners start again, switch back and run the workflow:

```
gh api -X PUT repos/<owner>/<repo>/pages -f build_type=workflow
gh workflow run pages.yml
```

## npm audit

Root `package.json` overrides `axios` to ^1.23.0 (GHSA-6746-99mh-37fc, GHSA-26pv-57r2-4g6r) and `es-toolkit` to ^1.54.0 (GHSA-mc5p-3gj7-h877); both suites (`web:e2e`, `web:e2e:protect`) pass with them. That clears the Stellar Wallets Kit's own high finding and 7 others (15 high before, 8 after).

The 8 left are one advisory: `zod` 3.22.4 under `@reown/appkit-wallet` (GHSA-mrhx-c7xc-m3w5, fixed only in zod 4.6.6), reported up through the `@reown/appkit-*` packages. No 3.x release has the fix and forcing zod 4 is a major version change, so it is not overridden. It does not touch the signing path: `wallet.ts` loads the kit with `defaultModules()`, which does not include the WalletConnect (Reown) module, and none of `@reown`, `@walletconnect`, `zod`, `axios` or `es-toolkit` is in the built `web/dist` bundle; transactions are signed by the wallet extension through the kit's `signTransaction`.
