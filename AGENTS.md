# Notes for coding agents

Start here: `npm ci` then `npm run demo`. Node 22.18 or newer. No keys or env vars are needed; the demo makes testnet keys and funds them with friendbot.

## Layout

- `contracts/` Rust (soroban-sdk 30.0.0, target wasm32v1-none, Stellar CLI 30.0.1). account, guard, rescue_delegate, mocks/demo_oracle, mocks/mock_comet.
- `packages/core/` the single source of truth for health math, auction math, fee economics, the rescue builder and error names. The CLI, the keeper service (`npm run keeper:service`, the two public keepers on Azure VMs in different regions, `deploy/azure/`), the optional Cloudflare keeper worker (`keeper-worker/`, not deployed) and the web app all import from here. Do not reimplement any of it elsewhere.
- `vendor/blend/` unmodified Blend v2.0.0 release wasm. Never edit; hashes are in SOURCES.md.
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
npm test
npm run typecheck
npm run scan:secrets
```
