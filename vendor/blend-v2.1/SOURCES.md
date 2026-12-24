# Blend wasm fetched from mainnet ("Fixed v2.1" pool)

These three files are the wasm behind Blend's mainnet pool
`CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO`, its backstop and
its pool factory, fetched read-only on 2026-12-24 (mainnet ledger about
66,170,560, protocol 30) with:

```sh
RPC=https://soroban-rpc.mainnet.stellar.gateway.fm
PP="Public Global Stellar Network ; September 2015"
stellar contract fetch --id <contract id> --rpc-url $RPC --network-passphrase "$PP" -o <file>
```

(Stellar CLI 30.0.1.) The backstop and factory ids were read from the pool's
and the backstop's instance storage (`Backstop` and `PoolFact` keys).

| File | Mainnet contract | Size (bytes) | sha256 |
|------|------------------|--------------|--------|
| `pool_CBAKAZUE.wasm` | pool `CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO` (name "Fixed v2.1") | 57328 | `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` |
| `backstop_CCS4AZ5O.wasm` | backstop `CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ` | 30772 | `c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2` |
| `pool-factory_CACUXRNB.wasm` | pool factory `CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL` | 3230 | `31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9` |

The factory's `PoolMeta.pool_hash` is `a41fc53d...` too, so pools it deploys run the same pool wasm.

## What "v2.1" is

All three files are byte-identical to the Blend v2.0.0 release builds in
`vendor/blend/v2.0.0/` (`cmp` finds no difference; `stellar contract info
interface` prints the same interface for each pair). "v2.1" is the pool's
name, not a different build. So the reserve layout, health math, request
types and auth are the v2.0.0 ones by construction.

## Tests

```sh
cargo test -p guard --features blend-mainnet --locked
```

runs every guard test (the one-stroop HF boundary in `blend_spike.rs`,
rescue, post-condition, auction rescue, security and the properties) against
these files instead of `vendor/blend/v2.0.0/`. CI runs it without the slow
properties.

Licence: Blend v2 is MIT on upstream `main` since commit `f0331f17`
(see `vendor/blend/SOURCES.md`). Nothing here was patched or rebuilt.
