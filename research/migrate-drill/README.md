# Move-a-loan drill evidence (testnet, 2026-12-26)

`npm run drill:migrate` (demo pool) and `npm run drill:migrate -- --pool blend` (Blend's own TestnetV2 pool). Each run uses a fresh friendbot wallet:
1. It opens a plain wallet loan, deploys the Parachute account and moves the loan with `contracts/migrator` (wasm `10fa9a2a`).
2. It puts a reserve in the account and registers it (trigger 1.05, target 1.15).
3. It waits until a public keeper from `deployments/public-keeper.json` rescues the moved loan.

The raw runs are in `demo.json` and `blend-testnetv2.json`. `e2e-protect-move.json` is the same flow on `/protect` with a test key (`npm run e2e:migrate -w web`).

| | demo pool | Blend TestnetV2 |
|---|---|---|
| wallet loan | 10,000 XLM, 2,036 PUSD, HF 1.0499 | 2,000 XLM, 691 USDC, HF 1.0394 |
| plan (steps per tx) | 8, 8, 8, 2, then the dust collect | 8, 8, 8, 8, 3, then the dust collect |
| fees paid for the move | 0.110 XLM (estimate 0.152) | 0.173 XLM (estimate 0.230), plus 3 reverted attempts |
| migrator balance after | 0 XLM, 0 PUSD | 0 XLM, 0 USDC |
| rescue | Italy North, 12 s after the drop, HF 1.0200 to 1.1500 | Malaysia West, 12 s after registration, HF 1.0394 to 1.1500 |

Demo pool links:
- Moves: [1](https://stellar.expert/explorer/testnet/tx/0b7e55e3d21963eb3db0cbdcc06fe12fe1d3723f9a7a8130fd44819437c1656b), [2](https://stellar.expert/explorer/testnet/tx/2befe71165c57087092f883580f3ec55d174a611c72a0543d64921d3a05c45aa), [3](https://stellar.expert/explorer/testnet/tx/5b07c917786c8eff3a8dc697795b42c8f1f51f723980a0cc9a1bda4bbe44f520), [4, closing](https://stellar.expert/explorer/testnet/tx/9e3ad98c60e32e8dc6b27b3876cc6b04a086ccf786d09a6269bcae8138caf3b9), [5, dust](https://stellar.expert/explorer/testnet/tx/e8dc6adc9d5670d13e98ae02b12514822d7e40e68ffccca30288821cc60f507d).
- Setup: [reserve](https://stellar.expert/explorer/testnet/tx/b04e5da7394ad73689d76aed472a1743b32eb88db5e6f49ae7b48cfbb542f95a), [register](https://stellar.expert/explorer/testnet/tx/3d83c3f6c213d994b9acd1001e64c36cec4937622c1822949e08d77920cdfa86), [price drop](https://stellar.expert/explorer/testnet/tx/d2a69c0e8a4dec8b86fa3703ab67bb79b536e6c346697776d6f86c2440c2cc60).
- Rescue: [public keeper](https://stellar.expert/explorer/testnet/tx/f1fdaba3562fb2195562a403e2adaba5a8ff47b19c998191939acc459a889069).

Blend TestnetV2 links:
- Moves: [1](https://stellar.expert/explorer/testnet/tx/842c3d6e6b7aa44f15ec677a360d5ca0ddb8d489feec5fc1f6200ed1ba32559c), [2](https://stellar.expert/explorer/testnet/tx/94c6a682c7cc72b43624f1ebc08e239ae907e4c9951bb316ce5c0f78ccc5d8eb), [3](https://stellar.expert/explorer/testnet/tx/769e0e6f0bdf2b990520a89172db4009f410082e5d4a95930cbc7744e31396f1), [4](https://stellar.expert/explorer/testnet/tx/da5169777fa146e149a97418b591ba38740970e8bc15a9cf8a5610cdd1cec67c), [5, closing](https://stellar.expert/explorer/testnet/tx/0edb6070813877c37f2fd6905e8ee65d0583759a97d542b2ac39f12c6ec490fc), [6, dust](https://stellar.expert/explorer/testnet/tx/63d809ff82e37f8009c8574a2e81853ea7e8bac5b05e2c11f7f3d1c77b3cc8e5).
- Setup: [reserve](https://stellar.expert/explorer/testnet/tx/5475d3a8e5e63907ab31c132582634a04424d5756f3f7d668e9110e176441bfa), [register](https://stellar.expert/explorer/testnet/tx/4f9ee0a98d9b6f25c87573308e0f62fe6c1f112068e6e3c6fe51c0e1dd624def).
- Rescue: [public keeper](https://stellar.expert/explorer/testnet/tx/9ac36b22abdb6f2c200dc33a34f456ecdfc844de1e9acc22e1a23d799baef957).

## What TestnetV2 taught us

The demo pool's XLM is not borrowed, so its b_rate does not move between simulation and the ledger. On TestnetV2 it does, and that exposed two problems.

1. **A closing "withdraw all" fails auth.** The account authorizes `SupplyCollateral(got)` with the exact amount recorded in simulation. A withdraw-all instead withdraws the position as it stands when the transaction lands, so the two no longer match, and the host refuses with "Unauthorized function call for address" ([tx 00d9cc04](https://stellar.expert/explorer/testnet/tx/00d9cc0442a90cd425c6a1732d8994be8c45b523925c923db3aae84e6b4d2b5a), first migrator `760efa59`).
   - The fix: the closing transaction names its last withdrawal, a few stroops under the position.
   - The wallet then collects that dust itself, a pool submit that only the wallet authorizes.
   - The migrator now lets a side with no debt pass its end check, since the guard's health view refuses a zero-debt position with NoDebt.
2. **A busy pool changes between simulation and the ledger.** Another user's submit in the same ledger can make ours write the reserve's `EmisData`, which simulation had only read. The host then refuses with "access contract data key outside of the footprint", or the call needs more instructions than simulated.
   - Each such transaction reverts whole. The drill plans it again from fresh chain state and resends it: 3 times in this run ([09c2ab8b](https://stellar.expert/explorer/testnet/tx/09c2ab8b912c58e1a1635cb96d12975063acbd52dcef7d20880d14a1f0f03d58), [97449f4f](https://stellar.expert/explorer/testnet/tx/97449f4f084271b81cc1d633a2dc275e8c251785a2ccd25a57e52023daf848a8), [301ff4a6](https://stellar.expert/explorer/testnet/tx/301ff4a6f90fb532c12f690a75604ce34035a83e7804deaea81671b755d383f5)).
   - `/protect` says so and plans again when you review the next transaction.
   - Migrate transactions carry a 25% instruction margin.
