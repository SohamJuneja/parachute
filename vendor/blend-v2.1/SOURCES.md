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

Blend v2.1 is Blend's current mainnet deployment: the v2.1 factory, its
backstop and the pool "Fixed v2.1" (https://docs.blend.capital/mainnet-deployments,
section "v2.1"). Its code is the release Blend publishes under the tag
`v2.0.0`: all three files are byte-identical to the release builds in
`vendor/blend/v2.0.0/` (`cmp` finds no difference; `stellar contract info
interface` prints the same interface for each pair). Blend's own testnet runs
the same three hashes (blend-utils `testnet.contracts.json` at `3e719416`:
`lendingPoolV2`, `backstopV2`, `poolFactoryV2`).

The older v2 deployment (backstop `CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7`,
factory `CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU`) runs these
same three files too (fetched the same way on 2026-12-29, mainnet ledger
about 66,238,600: backstop `c1f4502a`, factory `31328050`, pools FixedV2
`CAJJZSGM` and YieldBloxV2 `CCCCIQSD` both `a41fc53d`). So v2.1 is new
instances of the same code: a new backstop, factory and pool. On that ledger
both old pools were on ice (`get_config().status` 3) and the v2.1 pool was
admin active (status 0); Blend refuses new borrowing at any status above 1
(pool/src/pool/pool.rs:75-82 at the tag). The README's "Which Blend" section
has the rest.

So the reserve layout, health math, request types and auth are the ones at
the tag by construction.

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
