# Notes for coding agents

## How to run

```
npm ci
npm run demo
```

Node 22.18 or newer. No keys or env vars are needed; the demo makes testnet keys and funds them with friendbot. About 2.5 minutes.

## Commands

Everything runs on Stellar testnet unless it says otherwise. Times were measured on 2026-12-29 from one machine. Anything that moves the price takes the shared demo oracle's lock first, and can wait up to about 200 s more if another run holds it.

| Command | What it does | Time |
|---|---|---|
| `npm run demo` | Two identical loans, a crash, a keeper rescue of the protected one and a real auction on the other; the fill is projected | about 2.5 min |
| `npm run demo:full` | The same, but waits for a real liquidator to fill the auction and writes `docs/evidence.json` | about 17 min |
| `npm run keeper -- --once` | Your own keeper: one pass over every protected loan on both guards, rescuing any that are due (`-- --watch` repeats on every ledger until stopped) | one pass; `--watch` runs until stopped |
| `npm run keeper:service` | The public keeper as a service (what the two Azure VMs run): JSON logs, a heartbeat every 2 minutes, a TTL pass 5 minutes after start and then daily | runs until stopped |
| `npm run drill:keeper` | A fresh protected loan, XLM to $0.245, then waits for a public keeper's rescue event | 88 s (the rescue landed 11 s after the drop) |
| `npm run drill:keeper -- --pool blend` | The same on Blend's own TestnetV2 pool. Before borrowing it reads the USDC reserve's utilization and, above 90%, first supplies USDC from Blend's testnet faucet; after the rescue it repays the loan | 58 s (the rescue landed 11 s after registration; USDC was 84% utilized, so no faucet step). With the faucet step forced: 69 s |
| `deploy/azure/drill-failover.sh [1\|2] [--oz] [--pool blend]` | Stops one public keeper's service, runs `drill:keeper` (with `--oz`, `drill:oz`) for the other, starts the first again even if the drill fails (needs `az` and the VMs) | `drill:keeper` plus three `az vm run-command` calls; not timed here |
| `npm run drill:auction` | Opens a real liquidation auction on a protected loan, waits until it is about 50 ledgers old, then rescues it and checks the auction is gone. Uses `.keys/` when it has all four roles, otherwise throwaway keys friendbot funds, like `npm run demo` | 356 s |
| `npm run drill:migrate` | Moves a plain wallet's Blend loan into a Parachute account and waits for a public keeper to rescue it (`-- --pool blend` for TestnetV2) | about 4 to 8 min, depending on other visitors' crash demos (the last run was 471 s, 159 s of it waiting for the oracle lock) |
| `npm run drill:oz` | An OpenZeppelin smart account (OZ's multisig example) owned by a friendbot key: the two Parachute rules and their rent (past the 30 days a public keeper needs to keep them alive), a loan on the live demo guard, XLM to $0.245, then waits for a public keeper's rescue and checks a keeper's TTL pass takes the account into upkeep (`-- --self`: the drill key rescues after 30 s if none has; `-- --pool blend` for TestnetV2; `-- --passkey`: the account's one owner is a passkey instead, deployed and signed for through SDF's Smart Account Kit 0.11.1 with a software P-256 passkey (`scripts/lib/soft-passkey.ts`), the friendbot key only paying fees; `-- --out <file>`: the record goes to that file, not `deployments/testnet.json`, whose drill records the README cites) | 109 s with the rent and upkeep steps (Italy North rescued 11 s after the drop); `--pool blend` 48 s before them (rescued 11 s after registration); `--passkey` 132 s (Italy North rescued 22 s after the drop) |
| `npm run deploy:oz-policy` | Deploys the OpenZeppelin policy for both guard pairs and uploads the OZ account wasm, additively; rewrites `deployments/testnet.json` | 28 s |
| `npm run break` | The twenty-four attacks from /break (twelve on Parachute accounts, twelve on OpenZeppelin smart accounts), simulated; nothing is signed or sent | 54 s |
| `npm run setup:break` | Remakes the two target accounts /break attacks and rewrites `deployments/break-targets.json`; run it only when the targets must change (`-- --oz`: only the OpenZeppelin targets, on the demo guard's policy, keeping the rest) | not timed (it replaces the live targets); 11 transactions, about a minute; `--oz` 166 s before the rent step: 19 transactions (now 22, one rent extend per account), then a PUSD trustline and a rescue (its own when no public keeper rescues within 30 s) |
| `npm run live-risk` | Mainnet, read-only: how many loans on Blend's Fixed v2.1 pool sit near liquidation, and the pool's oracle against the median of Reflector, RedStone and Chainlink; rewrites `research/live-risk.json` (`-- --out <file>` writes elsewhere; `-- --oracle`: only the oracle check, writes nothing) | 33 s; `--oracle` 8 s |
| `npm run backtest` | What a rescue would have cost the borrowers in the mainnet liquidation data; reads the committed price cache, no network (`-- --fetch` rebuilds the cache first) | 6 s |
| `npm run example:protect` | `examples/protect-a-loan.ts`: a wallet adding protection to a Blend loan, step by step, with a fresh friendbot key | 56 s |
| `npm run measure:rescue` | Simulates a normal and an auction-window rescue and prints resources against network limits (sends only setup transactions). Uses `.keys/` when it has all four roles, otherwise throwaway keys friendbot funds, like `npm run demo` | 140 s |
| `npm run verify:wasm` | Rebuilds every contract, compares it with `wasm/SHA256SUMS` and with what is deployed, and checks each guard's oracle (`-- --build-only` is offline, as CI runs it) | 46 s with a warm cargo cache |
| `npm run ttl` | One TTL pass: extends every entry the keeper depends on to the network maximum (`-- --read` only prints `live_until`) | 15 s; `--read` 7 s |
| `npm test` | The TypeScript unit and property tests in `packages/core` (health, auction, fees, keeper state, TTL, migration, attacks, alerts, the oracle check) | about 25 s |
| `cargo test` | Every contract test, including the guard against Blend's real wasm and the one-stroop HF boundary | about 7 min from a cold build |
| `npm run setup:testnet -- --fresh` | Deploys the whole stack yourself and rewrites `deployments/testnet.json` | about 7 min on a fresh clone, about 4 of them on-chain |
| `npm run web:dev` | The web app locally | runs until stopped |
| `npm run web:e2e:mobile` | Checks the demo page and /protect at 390 px for anything that overflows (after `npm run web:build`) | 20 s |
| `npm run web:e2e:passkey` | /protect's passkey path in a browser with a virtual WebAuthn authenticator (Chrome DevTools protocol): the fee key, a new passkey and the account the kit deploys with it (node checks rule 0's one signer is that passkey), the two policy rules (the passkey signs each) and their rent, a loan, register, pause (a drill must fail with `Paused`), resume, a rescue the passkey does not sign, and a reload that finds the account again; the authenticator's signature counter must rise once per passkey action (after `npm run web:build`; `E2E_WIDTH=390` for mobile) | 218 s (1366 px) and 219 s (390 px) on 2026-12-31; the passkey signed 7 times, the rescue none |
| `npm run web:e2e:oz` | /protect's OpenZeppelin path in a browser with a test key: deploy the account, a rule for the replaced policy planted from node and removed by the page, the two policy rules and their rent (node checks they then live past 30 days), a loan, register, pause (a drill must fail with `Paused`), resume and a rescue (after `npm run web:build`; `E2E_WIDTH=390` for mobile) | 244 s (1366 px) and 266 s (390 px) on 2026-12-30; up to about 420 s when other runs hold the demo oracle |
| `npm run web:gif` | Records `docs/demo.gif` from a live run (needs ffmpeg) | not timed here |
| `npm run web:brand` | Renders `web/public/apple-touch-icon.png` (180 px) and `web/public/og.png` (the 1200 x 630 link preview, the tagline in Archivo) from `web/public/logo.svg` in the local Chrome; commit both after changing the logo or the tagline | 2 s |
| `npm run mainnet:rescue -- --dry-run` | Mainnet, simulated only: one rescue on Blend's "Fixed v2.1" pool; nothing is sent ([scripts/mainnet/](scripts/mainnet/README.md)) | not timed here |

## Layout

- `contracts/` Rust (soroban-sdk 30.0.0, target wasm32v1-none, Stellar CLI 30.0.1). account, guard, rescue_delegate, mocks/demo_oracle, mocks/mock_comet.
- `contracts/oz/` its own workspace (soroban-sdk 28.0.0, OpenZeppelin Contracts for Stellar v0.8.0): the Parachute policy for OpenZeppelin smart accounts and OZ's multisig example account. Build it with `stellar contract build` inside that folder; the built wasm is committed in `contracts/oz/wasm` for `contracts/guard/tests/oz_account.rs`, and `npm run verify:wasm -- --write` refreshes both.
- `packages/core/` the single source of truth for health math, auction math, fee economics, the rescue builder and error names. The CLI, the keeper service (`npm run keeper:service`, the two public keepers on Azure VMs in different regions, `deploy/azure/`), the optional Cloudflare keeper worker (`keeper-worker/`, not deployed) and the web app all import from here. Do not reimplement any of it elsewhere.
- `vendor/blend/` unmodified Blend v2.1 wasm: Blend's release builds under the tag `v2.0.0`, byte-identical to Blend's mainnet v2.1 deployment (`vendor/blend-v2.1/`). Never edit; hashes are in SOURCES.md.
- `deployments/testnet.json` static addresses. Per-run demo state goes to `deployments/.demo-state.json`, which is gitignored.

## Rules

- Never commit anything under `.keys/`, any `.env`, or a Stellar secret seed. `npm run scan:secrets` must pass. CI runs the same check.
- Health factor math must match Blend's to the stroop. If you change `health.rs` or `packages/core` health code, run the boundary tests.
- Every on-chain error should surface by name through `describeError`, never as `[object Object]`.
- The demo oracle is shared: take its lock before moving a price and release it in `finally`.
- Contract changes need a fresh deploy (`npm run setup:testnet -- --fresh`) and then `npm run verify:wasm`.

## Checks before you push

```
cargo test
cargo clippy --all-targets -- -D warnings
(cd contracts/oz && cargo clippy --all-targets -- -D warnings)
npm test
npm run typecheck
npm run scan:secrets
```
