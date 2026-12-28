# Move-a-loan drill evidence (testnet, 2026-12-27)

`npm run drill:migrate` (demo pool) and `npm run drill:migrate -- --pool blend` (Blend's own TestnetV2 pool). Each run uses a fresh friendbot wallet:
1. It opens a plain wallet loan, deploys the Parachute account and moves the loan with `contracts/migrator` (wasm `ef6cc94d`).
2. Before the move, a second key deploys a look-alike account, and the drill checks that the migrator refuses it (below).
3. It puts a reserve in the account and registers it (trigger 1.05, target 1.15).
4. It waits until a public keeper from `deployments/public-keeper.json` rescues the moved loan.

The raw runs are in `demo.json` and `blend-testnetv2.json`. `e2e-protect-move.json` is the same flow on `/protect` with a test key (`npm run e2e:migrate -w web`).

| | demo pool | Blend TestnetV2 |
|---|---|---|
| wallet loan | 10,000 XLM, 2,036 PUSD, HF 1.0499 | 2,000 XLM, 691 USDC, HF 1.0394 |
| plan (steps per tx) | 8, 8, 8, 2, then the dust collect | 8, 8, 8, 8, 3, then the dust collect |
| fees paid for the move | 0.114 XLM (estimate 0.153) | 0.174 XLM (estimate 0.231) |
| retries | 0 | 0 |
| migrator balance after | 0 XLM, 0 PUSD | 0 XLM, 0 USDC |
| rescue | Italy North, 11 s after the drop, HF 1.0200 to 1.1500 | Italy North, 11 s after registration, HF 1.0394 to 1.1500 |

Demo pool links:
- Moves: [1](https://stellar.expert/explorer/testnet/tx/bd00ceb2dfec86298d7799175aa29d5fb931c707ccd4286b2925e9fbf49fb775), [2](https://stellar.expert/explorer/testnet/tx/3fab7c80d7cf2513b1f3a7618afac9295e608e295994e3e1a37346e05a438f3d), [3](https://stellar.expert/explorer/testnet/tx/d829dc2efedba700d84905d1a4316c95b81cc8fc8cd763b1483de68bc44979fe), [4, closing](https://stellar.expert/explorer/testnet/tx/e5b655a4a56266f12838a48293c202c2b2eaf140cc5e549c4fe9e79778d6408d), [5, dust](https://stellar.expert/explorer/testnet/tx/65196ae3ff4d93f70653fd5b6be802798cd327fb56c38575d2910a68ddc861db).
- Setup: [account](https://stellar.expert/explorer/testnet/tx/1aa1b8cde2435d3a951395e24fd0855a669dbfac174a8a5c46f48ab3606a0fd9), [look-alike](https://stellar.expert/explorer/testnet/tx/83fc4a34223e7e6eb84bf9d8988c7857c31647014a78e700a90ed4ed27503fa7), [reserve](https://stellar.expert/explorer/testnet/tx/3da9fef421da7a9e57fa8d09c7cc867ed43a0e643172be97ad97de2bf7ab557c), [register](https://stellar.expert/explorer/testnet/tx/9098395a020787a2d3f868806caf91bc55e08614fc4a80c79bbd05b5f437a8e3), [price drop](https://stellar.expert/explorer/testnet/tx/dd12f3630183b6e7fc82c32102e383f552915bb914ef111ccfe03ad551c56c1f).
- Rescue: [public keeper](https://stellar.expert/explorer/testnet/tx/23c93fba68f7476190edf6f2169e2d6135d0097d7f1a21942055ad6fd2f58c53).

Blend TestnetV2 links:
- Moves: [1](https://stellar.expert/explorer/testnet/tx/5179c240f0b73d07df742bdf423e9b37b8c0c2a6dcd2fc1c5d8615957e3e6afa), [2](https://stellar.expert/explorer/testnet/tx/2ce96cf971aaf5f174f57e129079df69699c6fcdda61cf8531e796975a4dabc9), [3](https://stellar.expert/explorer/testnet/tx/4bd65cef0d0b9c14de16a32201e1f6430420dc4717725f4745e0321e81ece5bf), [4](https://stellar.expert/explorer/testnet/tx/934fa89b74b078d98091722103757b0bfb605164d29176a6e02be925664b325e), [5, closing](https://stellar.expert/explorer/testnet/tx/b1ee991406a62bd84e276864e67b7192862fac7c7e0e42e47f2ab18b130081a3), [6, dust](https://stellar.expert/explorer/testnet/tx/5035e8d0630f990d84133d858f35a4c63421d2ad423c246cec28903e7aae6234).
- Setup: [account](https://stellar.expert/explorer/testnet/tx/412b5537dbcb0b2fe38bf267735cbb404edfaff08b84acf9683913049a4fd750), [look-alike](https://stellar.expert/explorer/testnet/tx/5bf8143c9ba011ee8140ed3226ed17a2d229eca4a5dd5eaf8567f6494d894005), [reserve](https://stellar.expert/explorer/testnet/tx/40a4d4f717c4347552d5a39874fb17a8437e26529cd2bdbb404093c245c54729), [register](https://stellar.expert/explorer/testnet/tx/9475a1f248d0989c993abbcbab59279d9dc23bba74e8877a9a747844f56b0152).
- Rescue: [public keeper](https://stellar.expert/explorer/testnet/tx/3053fabd4cf61bd2e488d31b1d881d5feada46643b75f4267bb99d1b5e10a639).

## Waiting out another run's crash demo (2026-12-28)

The demo pool's oracle is shared. Another run that holds its lock may have XLM down in any ledger, under the move's 1.01 floor, and puts the price back before it releases. Before each move transaction, `/protect` and the drill now wait while another address holds the lock and then plan from fresh chain state (`waitForFreeOracle` in packages/core/src/oracle-lock.ts). `/protect` checks again after the signature and does not send a transaction it planned before that lock. The drill takes the lock only to set the price and open the wallet loan, and again for the drop, so its move runs unlocked, like a visitor's.
- `demo-lock-wait.json`: `npm run drill:migrate`, 471 s. It waited 159 s for another run before [move 5, the dust](https://stellar.expert/explorer/testnet/tx/80c8c24e377ceb1d640ec8bb2583133928ecc681dfc7412419096d283cff720c), with 0 retries. Italy North [rescued](https://stellar.expert/explorer/testnet/tx/489ad83be2423bacf5f1e89569c2783b638742662387163ebf39563f1eba318d) it 11 s after the drop.
- `e2e-protect-move-lock-wait.json`: `npm run e2e:migrate -w web` while a throwaway key held the lock (no price change). The open readback was planned before that lock, so the page waited 67 s, planned move 2 again and asked for a new signature. A real visitor's lock then did the same (36 s). The third readback [landed](https://stellar.expert/explorer/testnet/tx/7eb4b22cd431f832562ad9cf424c44e1d221750ef02566dedb992ffcf860e367). Passed in 250 s.

## The look-alike account

Any key can deploy a genuine Parachute account whose owner is your wallet, so `owner()` alone proves nothing about who made it. A page that tricked you into moving your loan there would hand the loan to a contract set up by someone else (its rescue delegate, for one, is the maker's choice). The migrator now takes the account's deploy salt and requires the account to be the address your wallet itself deploys with that salt (`env.deployer().with_address(wallet, salt).deployed_address()`, contracts/migrator/src/lib.rs:236-243). Only your wallet can deploy there.

In both drills a second key deployed such a look-alike, owner the drill's wallet, and the drill simulated a move into it:
- demo pool, look-alike `CC2S7OL3DSC5YTSFC2MVSUDBICA6NVKLO26QRFW6XE7CJV7L4CZYO7HH`: `MigrateError::NotWalletsAccount (608) from migrator`;
- TestnetV2, look-alike `CCTQNCHBPXRYGWFYPXEKVF5E35FAW3LNUYM5ZNUEUCIVYMXQPRF7XGW6`: `MigrateError::NotWalletsAccount (608) from migrator (Blend TestnetV2)`.

The same call into the wallet's own account got past that check, and Blend then refused the empty step list (`PoolError::InvalidHf (1205)`), as expected. contracts/migrator/tests/migrate.rs `a_look_alike_account_is_refused` covers the same case and a wrong salt for the real account.

## What TestnetV2 taught us

The demo pool's XLM is not borrowed, so its b_rate does not move between simulation and the ledger. On TestnetV2 it does, and that exposed two problems.

1. **A closing "withdraw all" fails auth.** The account authorizes `SupplyCollateral(got)` with the exact amount recorded in simulation. A withdraw-all instead withdraws the position as it stands when the transaction lands, so the two no longer match, and the host refuses with "Unauthorized function call for address" ([tx 00d9cc04](https://stellar.expert/explorer/testnet/tx/00d9cc0442a90cd425c6a1732d8994be8c45b523925c923db3aae84e6b4d2b5a), first migrator `760efa59`).
   - The fix: the closing transaction names its last withdrawal, a few stroops under the position.
   - The wallet then collects that dust itself, a pool submit that only the wallet authorizes.
   - The migrator now lets a side with no debt pass its end check, since the guard's health view refuses a zero-debt position with NoDebt.
2. **A busy pool changes between simulation and the ledger.** Simulation runs against the last closed ledger. If another user's submit there already brought the reserve's emissions up to date, our simulation only reads the pool's `EmisData` and `UserEmis` entries, but in the next ledger our submit writes them. The host then refuses with "trying to access contract data key outside of the footprint" ([5c76dd85](https://stellar.expert/explorer/testnet/tx/5c76dd85a0c8c7bdacc315c7f1cfae9236316d4da08a88009046b30b4b7f7e11) was one, `EmisData(6)`).
   - The 2026-12-26 run hit this 3 times ([09c2ab8b](https://stellar.expert/explorer/testnet/tx/09c2ab8b912c58e1a1635cb96d12975063acbd52dcef7d20880d14a1f0f03d58), [97449f4f](https://stellar.expert/explorer/testnet/tx/97449f4f084271b81cc1d633a2dc275e8c251785a2ccd25a57e52023daf848a8), [301ff4a6](https://stellar.expert/explorer/testnet/tx/301ff4a6f90fb532c12f690a75604ce34035a83e7804deaea81671b755d383f5)); each reverted whole and was planned again.
   - The fix: every move transaction (migrate, auction cancel and the dust collect) moves the pool's `EmisData` and `UserEmis` keys from read-only to read-write in its footprint, and pays write fees for them (`withReadWrite` in packages/core/src/chain.ts, tested on the assembled envelope in packages/core/src/footprint.test.ts). The 2026-12-27 run had 0 retries on TestnetV2.
   - Migrate transactions also carry a 25% instruction margin.
   - The drill and `/protect` resend only what the ledger can change (a footprint or instruction count, a refundable fee, a sequence or time bound: `retryableTxFailure` in packages/core/src/errors.ts). A contract's refusal by code, such as migrator EndHfTooLow 606 or Blend AuctionInProgress 1212, would fail again and is reported instead. When a transaction's result is unknown (not found, or an RPC error), they read the chain and say whether it moved anything.

## Keeper rescues on TestnetV2

A rescue also calls the pool's submit, so it could meet the same race. Every transaction from both public keepers on Horizon (`include_failed=true`, 2026-12-23 to 2026-12-26): 2 rescue attempts on the TestnetV2 guard, 1 landed and 1 failed with guard `HfAboveTrigger` (302), because the other keeper had rescued that account first. None failed on the footprint. The sample is small, and the keeper code is unchanged.
