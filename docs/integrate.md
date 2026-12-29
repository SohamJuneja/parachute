# Add Parachute to your app

This guide is for wallets and apps that already let people borrow on Blend and want to offer a "protect this loan" option. It covers the calls, what the user signs, and what you should tell them. It runs on testnet today. Parachute is not audited and not deployed on mainnet.

The quickest way in is the example:

```
npm ci
npm run example:protect
```

[examples/protect-a-loan.ts](../examples/protect-a-loan.ts) makes a throwaway wallet key, funds it with friendbot and goes through the whole flow: deploy the account, open a loan inside it, set the reserve, register, read status, pause and resume. It prints a stellar.expert link for every transaction. A run takes about a minute, mostly waiting for ledgers.

## First: where the loan lives

Parachute protects a loan held by a **Parachute account**, a small contract account the user owns ([contracts/account](../contracts/account)). The rescue repays debt from that account's reserve, and that account is the one that authorizes it. The flow below opens a **new** loan inside the account.

A loan the user already has in their wallet can be moved into the account instead, without repaying it first: [contracts/migrator](../contracts/migrator) moves it in a few transactions, each one signed by the wallet. How it works, its limits (neither half is protected between the move transactions) and the drills on both pools are in the README's [Already have a Blend loan?](../README.md#already-have-a-blend-loan). /protect's "Move my existing loan" step does it in the browser, and `nextMigrateTx` and `migratePlan` in [packages/core/src/migrate.ts](../packages/core/src/migrate.ts) build each transaction from fresh chain state.

## What you need

- Node 22.18 or newer, or any bundler for the browser. The code is in `packages/core` (`@parachute/core` in this repo's workspaces, browser-safe, no Node built-ins). It is not published to npm. Import it from the repo or vendor `packages/core/src`.
- The deployment addresses in [deployments/testnet.json](../deployments/testnet.json). Turn them into the `Deployment` the functions take with `mergeDeployment(json)`.
- A `Chain`, from `makeChain({ rpcUrl, passphrase, explorer })`.

## The flow

Every step is a `Plan`: a title, a few sentences of plain-language summary, and one operation. Each is one transaction whose source is the user's wallet address, so the wallet signs once per step.

| Step | Function | On chain |
|---|---|---|
| 1. Deploy the account | `deployPlan(st, owner, index)` | `createCustomContract` with the account wasm (`st.wasm.account`) and constructor `(owner, rescue_delegate)` |
| Fund it | `fundPlan(st, owner, account, xlm)` | XLM token `transfer` from the wallet to the account |
| 2. Open the loan | `openPlan(st, owner, account, collateral, borrow, hf)` | `pool.submit(account, account, account, [SupplyCollateral XLM, Borrow PUSD])` |
| 3. Set the reserve | `trustlinePlan(st)`, then `withdrawPlan(st, owner, account, amount)` | the borrowed PUSD lands in the account; send what is not reserve to the wallet |
| 4. Register | `registerPlan(st, owner, account, { trigger, target, cap }, false)` | `guard.register(account, trigger, target, cap)` |
| 5. Read status | `readLoan(c, st, account)` | read-only: HF, debt, reserve, settings, paused, open auction |
| 6. Pause or resume | `pausePlan(owner, account, paused)` | `account.set_paused(bool)` |

More you will probably want:

- `protectAccountId(c, owner, index)` gives the account address before it exists. The address depends only on the wallet and the slot, so `findProtectAccounts(c, owner)` finds them again on any device.
- `borrowFor(collateral, hf, market)` and `hfFrom(...)`, with `readMarketView(c, st)`, size a loan to a starting HF.
- `repayPlan` repays from the reserve. `registerPlan(..., true)` changes the settings.
- `rescueHistory(c, st, account, fromLedger)` lists the rescues that landed.
- `readback(tx, st, names)` turns the prepared transaction back into sentences, so the user can check what they are about to sign.

### Signing

```ts
const b = plan.build;
const tx = b.kind === "soroban"
  ? await prepareOp(chain, owner, b.op, plan.title, { owners: b.owners })
  : await prepareClassic(chain, owner, b.ops);
const { signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), { networkPassphrase: Networks.TESTNET, address: owner });
await sendAndPoll(chain, TransactionBuilder.fromXDR(signedTxXdr, Networks.TESTNET) as Transaction, plan.title);
```

`prepareOp` simulates the transaction and adds the authorization the account needs. The account checks its owner with `owner.require_auth_for_args` inside `__check_auth`, and because the owner is also the transaction's source, that authorization rides on the transaction signature. The wallet sees a single `signTransaction` request, not a separate auth entry to sign. The `signTransaction(xdr, { networkPassphrase, address })` call above is Stellar Wallets Kit's (2.8.0, `esm/sdk/kit.js`). [web/src/protect/wallet.ts](../web/src/protect/wallet.ts) has the full version the /protect page uses.

### Settings

`guard.register` rejects a trigger outside (1.0000100, 1.5], a target that is not above the trigger or is over 2.0, and a cap that is not positive (`GUARD_BOUNDS` in packages/core/src/protect.ts, from contracts/guard/src/lib.rs). The /protect page offers a narrower range, a trigger of 1.02 to 1.20 and a target up to 1.50 (`LIMITS`), and defaults to a trigger of 1.05 and a target of 1.15 (`DEFAULTS`). `settingsProblems(s)` returns what is wrong with a proposed setting as sentences you can show.

## What to tell the user

- **The reserve is their own money.** A rescue repays their debt from it. The keeper's fee comes out of it too: 0.25% of the amount repaid at the trigger, rising to 2% as HF nears 1.0 (contracts/guard/src/fee.rs).
- **Protection runs out with the reserve.** Once the reserve is spent, or while protection is paused, Blend can liquidate the loan as usual. The stress model in `packages/core/src/stress.ts` shows the price where the first rescue fires, how many rescues the reserve covers, and the price Blend could liquidate below. That is the "what will this do for me" panel on /protect.
- **Nobody holds their keys.** The rescue delegate can only approve a repay of their own debt into their own account and one capped fee to the keeper, and only in the ledger the guard armed it.
- **Any keeper can rescue.** Keepers find new accounts on their own: our public keeper and `npm run keeper -- --watch` both pick up a registration without any sign-up. They only watch accounts that run Parachute's account wasm (`st.wasm.account`), or the known OpenZeppelin smart-account wasm (`st.wasm.oz_account`) whose owner installed the Parachute policy of that guard pair (`st.contracts.oz_policy`; the policy's `rules(account)` returns both rule ids, [oz.ts](../packages/core/src/oz.ts)). An account deployed from anything else is ignored (see Security notes in the README).

## Errors

Contract errors come back as `SimFailed` or `TxFailed` carrying the diagnostic events. `describeError(e, new ErrorNamer(st))` turns them into the contract error's name, code and contract, for example `GuardError::TriggerOutOfRange (323) from guard`. Show that text rather than the raw object.

## Testnet only

Everything here uses the demo pool, the PUSD test asset and the shared demo oracle on testnet. `ensureFreshPrices` in the example re-stamps a stale demo-oracle price before the borrow, which only makes sense on testnet. On mainnet the pool's own oracle prices the loan. `scripts/mainnet/` holds the mainnet preparation work and its hard stops.
