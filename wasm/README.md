# Reproducible wasm

`SHA256SUMS` pins the sha256 of every Parachute contract as built from this commit:

| Contract | Built file |
|----------|------------|
| account | `target/wasm32v1-none/release/account.wasm` |
| demo_oracle | `target/wasm32v1-none/release/demo_oracle.wasm` |
| guard | `target/wasm32v1-none/release/guard.wasm` |
| mock_comet | `target/wasm32v1-none/release/mock_comet.wasm` |
| rescue_delegate | `target/wasm32v1-none/release/rescue_delegate.wasm` |

The Blend v2.1 wasms are not built here. They are Blend's release binaries (tag `v2.0.0`, the same bytes as Blend's mainnet v2.1 deployment), pinned in `vendor/blend/SOURCES.md`.

## Toolchain

| Tool | Version | Where it is pinned |
|------|---------|--------------------|
| rustc | 1.100.1 | `rust-toolchain.toml` |
| stellar-cli | 30.0.1 | CI downloads the release tarball and checks its sha256 (`.github/workflows/contracts.yml`) |
| soroban-sdk | 30.0.0 | `Cargo.toml` (`=30.0.0`) and `Cargo.lock` |

Build command: `stellar contract build`, the same one `scripts/setup-testnet.ts` deploys from. With stellar-cli 30.0.1 it runs `cargo rustc --crate-type=cdylib --target=wasm32v1-none --release` per contract with `--remap-path-prefix` for the cargo registry, then optimizes the wasm (its build log prints both).

## Commands

```sh
npm run verify:wasm                 # build, compare with SHA256SUMS, then fetch every deployed contract and compare
npm run verify:wasm -- --build-only # build and compare with SHA256SUMS only (CI)
npm run verify:wasm -- --write      # rewrite SHA256SUMS after a contract change
sha256sum -c wasm/SHA256SUMS        # after a build, from the repository root
```

The fetch step reads contract ids from `deployments/testnet.json` and, when present, the per-run account ids from the gitignored `deployments/.demo-state.json`. It runs `stellar contract fetch --id <id>` against the RPC in `deployments/testnet.json` and compares with the local build (our contracts) or the vendored file (Blend). Any mismatch or failed fetch exits 1.

## What has been checked

- A build from a second checkout path on the same Windows machine gave byte-identical wasms. So workspace paths do not reach the wasm.
- Cross-platform: on 2026-12-24 a Linux build (WSL Ubuntu, rustc 1.100.1, stellar-cli 30.0.1 from the release tarball above, checkout under `/tmp`) reproduced all five hashes in `SHA256SUMS` (`sha256sum -c wasm/SHA256SUMS`: 5 OK). The hashes in this file were produced on Windows 11 (x86_64-pc-windows-msvc host).
- Before this branch's contract changes, the same toolchain rebuilt all five contracts to exactly the hashes deployed on testnet (`deployments/testnet.json`).
- After a contract change, guard and rescue_delegate hash differently from the testnet deployment until they are redeployed. `verify:wasm` reports that as MISMATCH on purpose.
