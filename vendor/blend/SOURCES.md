# Vendored Blend v2 wasms

These wasms are the official Blend v2.0.0 release binaries, downloaded unmodified from GitHub releases.
They are used only by `contracts/guard/tests/blend_spike.rs`.

## Source

- Repository: https://github.com/blend-capital/blend-contracts-v2
- Tag: `v2.0.0`, commit `c19abee5b9be4f49e0cda9057e87d343e5dcc095` (2025-04-14)
- All three per-contract release tags below point at that same commit (checked with `gh api repos/blend-capital/blend-contracts-v2/git/ref/tags/<tag>`).
- License at the `v2.0.0` tag: AGPL-3.0 (crate manifests and LICENSE at that commit). Upstream `main` was relicensed to MIT on 2026-10-26 (commit `f0331f17`, PR #66). That commit changes no contract code.
- As of 2026-12-17 there is no v2.1 tag or branch. `main` is 7 commits ahead of `v2.0.0`, all docs, audits, license and .gitignore.

## License

- The Blend v2 source was relicensed to MIT at commit `f0331f17` (PR #66, 2026-10-26) in https://github.com/blend-capital/blend-contracts-v2. That commit changes only license text, no contract code.
- The vendored wasms are the unmodified v2.0.0 release builds listed below. Nothing here was patched or rebuilt.
- This repository's own code is MIT, see `LICENSE` at the root.

## Files

| File | Release tag | Size (bytes) | sha256 |
|------|-------------|--------------|--------|
| `v2.0.0/pool_v2.0.0.wasm` | `v2.0.0_pool_cli22.0.1` | 57328 | `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` |
| `v2.0.0/backstop_v2.0.0.wasm` | `v2.0.0_backstop_cli22.0.1` | 30772 | `c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2` |
| `v2.0.0/pool-factory_v2.0.0.wasm` | `v2.0.0_pool-factory_cli22.0.1` | 3230 | `31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9` |

Download URLs follow `https://github.com/blend-capital/blend-contracts-v2/releases/download/<release tag>/<file name>`.

GitHub publishes no digest for these release assets, so the hashes above were computed locally with `sha256sum` right after download.
They pin these bytes. They do not prove the binaries reproduce from source: the wasms were not rebuilt here.

Verify:

```sh
sha256sum vendor/blend/v2.0.0/*.wasm
```

## soroban-sdk version used to build them

| Evidence | Value |
|----------|-------|
| Workspace `Cargo.toml` at `v2.0.0`, `[workspace.dependencies.soroban-sdk]` | `version = "22.0.7"` |
| `Cargo.lock` at `v2.0.0` | `soroban-sdk 22.0.7` |
| Embedded wasm meta, all three files (`stellar contract info meta --wasm <file>`) | `rssdkver: 22.0.7#211569aa49c8d896877dfca1f2eb4fe9071121c8`, `rsver: 1.81.0` |
| Embedded env meta, all three files (`stellar contract info env-meta --wasm <file>`) | Protocol v22 |
| `rust-toolchain.toml` at `v2.0.0` | channel `1.81`, target `wasm32-unknown-unknown` |
| Release tag names | built with stellar-cli 22.0.1 |

The Cargo.toml, the lockfile and the wasm metadata all agree on 22.0.7.

## Compatibility with soroban-sdk 30 testutils

SDK 22.0.7 is older than 30. Result under this workspace (`soroban-sdk 30.0.0`, `soroban-env-host 30.0.1` per `Cargo.lock`, rustc 1.100.1):

- All three wasms load through `soroban_sdk::contractimport!` and the generated clients and types compile with no errors or warnings.
- All three register and execute in the SDK 30 `Env::default()` host (default resource limits left on): `env.register` (backstop with constructor), `env.register_at` (pool factory with constructor), `upload_contract_wasm` (pool), and pool deployment from inside the factory wasm.
- Full lending path runs: backstop `deposit` and `pool_data`, pool `set_status(0)` (Active), two reserves, lender supply, collateralized borrow, interest accrual, a price crash, and a user liquidation `new_auction` read back with `get_auction`.
- Blend's `panic_with_error!` codes come back intact, e.g. `soroban_sdk::Error::from_contract_error(1205)` (InvalidHf) and `1204` (StatusNotAllowed).
- No SDK or protocol mismatch error was raised.

Caveat: the test replaces the Comet LP token behind the backstop and the SEP-40 oracle with small mocks. `comet.wasm` at this tag is a separate artifact built with soroban-sdk 20.5.0 (per its embedded meta). It is not vendored here and has not been tested under SDK 30.
