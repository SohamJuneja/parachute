# Moving a Blend loan you already have

From the [README](../README.md#already-have-a-blend-loan).

Most Blend loans sit in a plain wallet, where nothing can rescue them. On [/protect](https://sohamjuneja.github.io/parachute/protect/), "Move my existing loan" moves yours into your Parachute account, "Make a test wallet loan" gives you one to try it on, from a test key or a wallet such as Varial (your wallet signs a supply and borrow on the demo pool, after a PUSD trustline if it has none). `npm run drill:migrate` does the same from the command line.

**How it works.** [contracts/migrator](../contracts/migrator) runs a loop on the pool. In each step your account supplies the XLM your wallet just withdrew and borrows the debt asset, and your wallet repays with it. Each step is planned to leave both loans at about HF 1.01. Blend refuses any submit that would leave a loan under its own minimum of 1.00001, and the migrator checks both loans against 1.01 when the transaction ends, so the 1.01 floor holds per transaction, not per step. If anything fails, the whole transaction does nothing. The migrator never holds funds, and it checks that before it finishes ([lib.rs:306-309](../contracts/migrator/src/lib.rs#L306-L309)). It only moves a loan into the account your wallet deployed itself: it derives that address from your wallet and the account's salt, and refuses any other contract with NotWalletsAccount, even one whose `owner()` names your wallet ([lib.rs:236-243](../contracts/migrator/src/lib.rs#L236-L243)).

**How many steps.** With combined HF H and floor f = 1.01, each step moves about (H - f) / f of the debt, so a full move takes about f / (H - f) steps: 6 at HF 1.2, 12 at 1.1, 26 at 1.05 ([packages/core/src/migrate.ts](../packages/core/src/migrate.ts)). Every transaction is planned from fresh chain state, and /protect shows the transaction count and the total fee before the first signature.

**Limits.**

- At most 8 steps per transaction, because each step emits about 1.7 KB of contract events and the network caps a transaction at 16,384 bytes (`tx_max_contract_events_size_bytes` in testnet's settings). A longer move is split into chunks, and between chunks both loans sit near the HF the loan had.
- **Neither half is protected between move transactions.** The part still in your wallet is a plain Blend loan, and the part in your account is not registered with the guard until you turn protection on after the move. Sign the transactions one after another.
- If Blend opens a liquidation auction on your wallet between transactions, the next transaction cancels it first (Blend allows that only while the loan is healthy again, above 1.01 here); otherwise /protect stops and says so.
- The floor is 1.01, so a loan at or under it cannot be moved. Repay some first.
- One approval per transaction, so your wallet signs once for each. At HF 1.05 that is 5 approvals on the demo pool: 4 moves plus the last transaction, which collects a few stroops of dust back to your wallet.
- The closing move names the amount it withdraws, so no amount your account approves can change between signing and the ledger.
- Only XLM collateral and the pool's debt asset move.

**Drills** (2026-12-27). On the demo pool a 10,000 XLM loan at HF 1.05 moved in 4 transactions plus a dust collect, for 0.114 XLM in fees, and on Blend's own TestnetV2 pool a 2,000 XLM loan at HF 1.04 in 5 plus the dust collect, for 0.174 XLM, with no retries; in both, the migrator refused a look-alike account with NotWalletsAccount (608), and public keeper Italy North rescued the moved loan 11 seconds after the price drop or registration. Every transaction is linked in [research/migrate-drill/](../research/migrate-drill/README.md).
