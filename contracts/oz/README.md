# OpenZeppelin smart accounts

The frozen Parachute guard can rescue an OpenZeppelin smart account with no change to the guard, the rescue delegate or the Parachute account. This workspace holds the adapter for that, a policy, and the account it was tested with.

| Crate | Wasm | What it is |
|---|---|---|
| `policy` | `parachute_policy.wasm` | The Parachute policy. |
| `account` | `oz_account.wasm` | OpenZeppelin's `examples/multisig-smart-account/account`, copied unchanged. |

Both build against OpenZeppelin Contracts for Stellar v0.8.0 (commit `ddc327eb`, the latest release) on soroban-sdk 28.0.0. That is why they have their own workspace: the main one is on soroban-sdk 30.0.0.

## How a rescue is authorized

1. The account's owner adds two context rules. Neither has a signer, and each has this policy as its only policy. One is `CallContract(pool)` and the other is `CallContract(debt asset)`. OpenZeppelin lets a rule with no signers authorize a call when every policy on it accepts (`smart_account/storage.rs:358-364`, `491-505`).
2. A keeper calls `guard.rescue`. The guard arms the rescue delegate for this ledger, then calls `pool.submit` and the fee transfer.
3. For each authorization, the keeper sends an `AuthPayload` with no signers. The repay entry (the submit and the pool's pull) names the rule ids `[pool, debt]`, and the fee entry names `[debt]`. The ids come from `rules(account)`.
4. The account runs `enforce` on the policy. The policy reads the delegate's arm through `get_arm(account)` and approves only what the rescue delegate would approve:
   - one repay of the debt asset, up to the armed amount, with an auction delete allowed next to it;
   - the pool pulling exactly that total;
   - the armed fee to the armed keeper.

   Each of these is allowed once per ledger. The policy keeps its own record of what has been used, because the delegate only updates its own when a Parachute account calls it.

All other calls still need the account's own signers.

## The policy's interface

| Function | Who can call it | What it does |
|---|---|---|
| `__constructor(rescue_delegate)` | | Reads the pool and debt asset from `delegate.config()`. There is one policy per guard pair. |
| `rules(account)` | anyone | The rule ids a keeper names, `{pool, debt}`. Returns `NotInstalled` (701) until both rules exist. |
| `paused(account)` / `set_paused(account, paused)` | anyone / the account | The owner's pause. While it is set, every rescue fails with `Paused` (722). |
| `account_state(account)`, `config()`, `get_use(account)` | anyone | Views. |
| `keep_alive(account)` | anyone | Extends the TTL of the policy's instance and code, the account's entry here, and the account's instance and code. |
| `install`, `uninstall`, `enforce` | the account | The OpenZeppelin `Policy` trait. |

`install` refuses:
- a rule that is not one of the two `CallContract` rules (`WrongRuleType`, 721);
- a second rule for the same contract (`AlreadyInstalled`, 723).

Removing a rule from the account uninstalls the policy from that rule. A pause outlives the rules: removing them and adding them again leaves the account paused until the owner calls `set_paused(account, false)`. `install` also extends the account's instance and code to the full TTL. The errors are 701-724, named in `packages/core/src/errors.ts`.

## Build and check

```sh
cd contracts/oz && stellar contract build    # Stellar CLI 30.0.1; plain cargo refuses soroban-sdk 28
npm run verify:wasm -- --build-only          # both workspaces against wasm/SHA256SUMS and contracts/oz/wasm
npm run verify:wasm -- --write               # after a change: new hashes, and new copies in wasm/
```

`wasm/` holds the built files. The main workspace's tests import them from there (`contracts/guard/tests/oz_account.rs`, run by `cargo test`). `verify:wasm` checks that a fresh build matches them byte for byte.

## On testnet

`deployments/testnet.json` has:
- `contracts.oz_policy`, for the demo pool's guard pair;
- `blendTestnetPool.oz_policy`, for TestnetV2's;
- `wasm.oz_policy` and `wasm.oz_account`.

To redeploy the policies, run `npm run deploy:oz-policy`. `npm run drill:oz` opens an OpenZeppelin account with a loan on the live guard and waits for a public keeper to rescue it.
