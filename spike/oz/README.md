# Spike: OpenZeppelin smart accounts protected by the frozen guard

Branch `spike/oz-account`, not for merge. Verdict: **GO**.

OpenZeppelin Contracts for Stellar, latest release **v0.8.0** (2026-10-20, commit ddc327eb; soroban-sdk 28.0.0). The pre-release v0.9.0-rc.1 (2026-12-04) has the same `smart_account/storage.rs` byte for byte and the same `Policy` trait signature.

An OZ smart account can be rescued by `guard.rescue` with the guard, rescue_delegate and Parachute account contracts unchanged. The adapter is an OZ **policy**, not a signer: `parachute-policy/`, 15,199 bytes.

## How it works

guard.rescue needs nothing from the account contract itself. It needs two authorizations from the account:

1. `pool.submit(account, account, account, [Repay])` with its nested `PUSD.transfer(account, pool, amount)`.
2. `PUSD.transfer(account, keeper, fee)`.

It also extends the account's code TTL.

The OZ account gets two context rules, `CallContract(pool)` and `CallContract(PUSD)`. Each has **no signers** and the Parachute policy as its only policy.

OZ allows a rule with no signers when it has a policy (`storage.rs:491-505`). With policies present, OZ leaves the decision to them (`storage.rs:358-364`). The v0.9.0-rc.1 `policies/mod.rs` says so in so many words: "If every policy accepts an empty signer set and its other conditions are met, the rule authorizes the call without signatures."

The policy's `enforce` gets each context. It reads the guard's arm through the delegate's public `get_arm(account)` and approves exactly what rescue_delegate approves:
- from == spender == to.
- Only `Repay(PUSD)`, summing to at most the armed amount, plus at most one auction delete, and only next to a Repay.
- The pool's pull, for the exact total.
- The fee, to the armed keeper, for the armed fee, after the repay.

It allows each of these at most once per account per ledger.

The delegate's own once-flags are set only in its `__check_auth`, which an OZ account never runs. So the policy keeps the same flags in its own storage (`Use`).

## Questions from the brief

**How OZ context rules and policies authorize a call (v0.8.0 `do_check_auth`, storage.rs:629-689).**
1. The signature is an `AuthPayload { signers, context_rule_ids }`. The caller names one rule per auth context, and the ids are bound into the digest the signers sign.
2. Each context is checked against its rule's type, either Default or `CallContract(address)`, and against `valid_until`.
3. A rule without policies needs all its signers. A rule with policies defers the decision to them.
4. Every signer must belong to a selected rule, and is then authenticated.
5. Every policy of every selected rule runs `enforce(context, matched_signers, rule, account)`. A panic refuses the whole authorization.

**Can CAP-71 delegated auth or an OZ policy see the guard's arm?**
- **The policy can.** It reads `rescue_delegate.get_arm(account)` inside `enforce`, and the rescue used exactly that.
- **CAP-71 can't help here.**
  - OZ never calls `delegate_auth`.
  - Its `Signer::Delegated(addr)` runs `addr.require_auth_for_args((preimage,))` (storage.rs:396-412). So the unchanged rescue_delegate, used as an OZ signer, would see `account.__check_auth` as its root context and return 205 WrongRoot.
  - The keepers' existing path, the delegate attached via CAP-71, is refused by the OZ account. It can't decode the Void signature (probe d, `scecInvalidAction`).

**The auth tree on testnet (tx b477063d).** The keeper is the transaction source. The OZ account has two `sorobanCredentialsAddressV2` entries, and nothing else signs:
- **Entry 1:** contexts `pool.submit` then `PUSD.transfer(account → pool)`, with `AuthPayload { context_rule_ids: [1, 2], signers: {} }`.
- **Entry 2:** context `PUSD.transfer(account → keeper, fee)`, with `AuthPayload { context_rule_ids: [2], signers: {} }`.

The keeper simulates with `record_allow_nonroot`, as it does for Parachute accounts.

**CPU and footprint.** "Steady state" is a second OZ rescue, simulated. The comparison is a Parachute-account rescue on the demo guard, tx 4674a120. The limits are testnet's per-transaction limits from the CONFIG_SETTING entries.

| | OZ account | Parachute account | Limit |
|---|---|---|---|
| CPU instructions | 20,573,170 | 16,863,237 | 400,000,000 (5.1% used) |
| Footprint entries | 34 (24 read-only + 10 read-write) | 26 (17 + 9) | 400 |
| Write bytes | 2,484 | 2,236 | 132,096 |
| Disk read bytes | 116 | 116 | 200,000 |
| Resource fee | 52,504 stroops | 49,312 stroops | |

That's about 22% more CPU, from OZ's rule lookup and the policy's two cross-contract reads per context.

The first OZ rescue cost 624,228 stroops. That's most likely the one-time TTL extensions on contracts deployed minutes earlier: the guard's `keep_alive` extends the account's code (a fresh 47.5 KB upload) to the network maximum. The second rescue's fee shows the steady state.

## Testnet proof (demo pool, 2026-12-29)

The guard pair is a fresh instance of the deployed wasm: guard 3036a348…, rescue_delegate 066e34ce…, the same hashes as deployments/testnet.json. The public keepers watch the live guard, so they never saw this account.

| | Address |
|---|---|
| OZ account (examples/multisig-smart-account/account, unchanged) | CB4RKVXOKDJWTNVOR2SYCP24X7NNSBLQHJ4T5FM33VYX6SUWTYQ5VG6J |
| parachute-policy | CAP6ZZLOBMOQOZMSW74MLZBIBM7FAJLDQ2U62SPHCWA4VYUTT37RKCVN |
| guard (fresh instance) | CDIP74Q3ZAW6FZT2VJD7KITTRI6BIQ6NMUKEW2Z7TYMY5BVXNUAQZAZS |
| rescue_delegate (fresh instance) | CBHYQW4IEZ7OH7JOFHOJCAITUEZ4EIWIKM3JIIMLQNMK7YBAUGCACK7U |

Steps:
1. The owner (a `Signer::Delegated` G key on the account's Default rule) adds the two rules: f0792426, 53af5d15.
2. The owner opens 2,000 XLM / about 415 PUSD at HF 1.0301 (74451ceb), below the 1.05 trigger, so no price move was needed and the shared oracle stayed untouched.
3. The owner registers with the guard, trigger 1.05 and target 1.15 (c86f47b1).
4. **The rescue, b477063d:** `guard.rescue` took HF from 1.0301204 to 1.1499999, repaid 43.2608712 PUSD and paid a 0.3659868 PUSD fee (94 bps).
   - The policy's `Use` is `{repay_used: true, fee_used: true, pull_pending: 0}`.
   - The delegate's arm still reads `repay_used: false`, as expected, since its `__check_auth` never ran.

The refusals below were simulated, with nothing sent:

| Attempt | Result |
|---|---|
| a. Repay through the Parachute rule, before any arm | 702 NotArmed (policy) |
| b, b2. PUSD out to another contract, or to the keeper, through the Parachute rule outside a rescue | 703 ArmStale (policy) |
| c. PUSD out through the owner rule with no signature | 3002 UnvalidatedContext (OZ) |
| d. The keepers' current path (rescue_delegate attached, CAP-71) | Auth InvalidAction: the OZ account can't decode a Void signature |
| e. The first rescue's repay again, in a later ledger | 703 ArmStale |
| g. guard.rescue with a fee above the bound | 316 FeeAboveBound (guard, unchanged) |

Everything is in `evidence.json`. Run with `node spike/oz/proof.ts`, then `node spike/oz/proof.ts --again` for the follow-up. Build with `stellar contract build` in this folder; soroban-sdk 28 refuses plain cargo. The keys are in `.keys/oz-spike.json`, which is gitignored.

## Not proven here

- **Replay inside the same ledger as the rescue.** A live chain can't hold an arm in a simulated ledger (the same limit as /break). The policy's `Use` flags cover it, but only contract tests can show it.
- **The auction-cancel rescue** (request 9). The policy accepts it with the delegate's rules, but it wasn't exercised.
- **Owner signers other than a Delegated G key** (passkey or ed25519 External verifiers). The rescue path doesn't depend on them; the owner steps do.

## Estimate for the full build: about 7 to 9 working days

| Part | Days |
|---|---|
| **Policy hardening:** TTL keep-alive for its instance, code and `Installed` entries in `enforce` (nothing extends them today); a `rules(account)` view for keepers; a pause the keeper can read (OZ has no `paused()`; removing the rules works but is clumsy); events; one policy per guard pair (demo and TestnetV2); TTL watch list in ttl.ts | 1 |
| **Contract tests** in the soroban-sdk 30 workspace, loading the OZ account and policy wasm with the real Blend and guard wasm: happy path, auction cancel, every policy error, same-ledger replay, two rescues in one ledger, foreign rule ids, rules removed, HF boundary unchanged | 2 |
| **Keeper:** tell OZ accounts from Parachute accounts (the current keeper calls `paused()` and attaches the delegate; an OZ account registered on the live guard would fail every pass), build `AuthPayload` entries, skip paused accounts, fake-chain tests | 1 to 1.5 |
| **/protect "I have an OpenZeppelin smart account" option:** add the two rules and register in one flow, for owners whose signer is a G wallet (the spike's auth path, moved to core); e2e | 1.5 |
| **Build and verify:** a second, pinned build for the sdk-28 workspace (`stellar contract build`, OZ git rev, rustc pin), verify:wasm and the deploy script extended, docs | 1 |
| **Review:** a security pass on the policy and keeper path, with /break attacks for the OZ path | 1 |
| Optional: passkey (WebAuthn) OZ owners through OZ's smart-account tooling | 1 to 2 more |
