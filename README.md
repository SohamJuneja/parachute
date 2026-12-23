# Parachute

Blend liquidates you at the bottom. Parachute repays a little, early, from your own reserve, and anyone can pull the cord once the chain says you are falling.

Live demo: https://sohamjuneja.github.io/parachute/

Full README in progress.

## Quick start

`npm ci`, then `npm run demo`. Run `npm run scan:secrets` to check every tracked file for Stellar secret seeds (CI runs it too).

Contracts: `cargo test --workspace` (unit, Blend v2.0.0 integration and property tests) and `npm run verify:wasm`, which rebuilds every contract, checks `wasm/SHA256SUMS` and compares with the wasm deployed on testnet (see `wasm/README.md`).

Testnet only. PUSD stands in for USDC. The demo oracle is public by design.
