# One rescue on mainnet

`npm run mainnet:rescue -- --dry-run` checks everything it can and simulates what exists already. `-- --live` spends real XLM and refuses to start unless `PARACHUTE_MAINNET_LIVE=1` is also set. Parachute runs on testnet for the hackathon, so nobody has run `--live`. The script is [rescue.ts](rescue.ts); its header lists every step.

## Key

```sh
npm run mainnet:key
```

This writes `.keys/mainnet.json` (gitignored), or keeps the one that is there, and prints only the public G address. Never commit the file, and never paste the secret anywhere.

## What it does

1. Uploads the account, rescue_delegate and guard wasm, skipping any hash already on mainnet.
2. Deploys a rescue delegate and a guard for Blend's pool `CBAKAZUE` ("Fixed v2.1"). The guard reads the pool's oracle from `pool.get_config()`.
3. Deploys a Parachute account owned by the key. It sends the account 60 XLM, supplies the XLM as collateral, registers (trigger 1.05, target 1.15, cap 5 USDC) and borrows USDC to HF about 1.04.
4. Adds a USDC trustline to the key, then rescues the loan with the same key acting as keeper.
5. Closes everything and prints what came back:
   - the key returns its fee to the account;
   - the key buys the interest that accrued since the borrow (a few stroops, plus 0.001 USDC margin) with one XLM to USDC path payment;
   - the account repays everything and withdraws all collateral in one submit, then sends its XLM and USDC back;
   - the key burns its USDC dust by paying it to the issuer, and removes the trustline.

## Hard stops

- The key holds more than 200 XLM.
- Before `--live` sends anything, the projected fees exceed 65 XLM.
- During a live run, the simulated fees so far plus the next step's exceed 65 XLM.

A simulated fee is the inclusion fee plus the simulation's `minResourceFee`. Each transaction is sent with 20% more resource fee, and the network refunds the unused part.

## Cost (dry run, 2026-12-24)

| | XLM |
|---|---|
| upload account (5,287 bytes), simulated | 6.30 |
| upload rescue_delegate (11,886 bytes), simulated | 16.31 |
| upload guard (26,636 bytes), simulated | 37.86 |
| code TTL extension, projected | up to 30.23 |
| everything else, allowance | 5.00 |
| **projected total** | **up to 95.70** |

Almost all of an upload's fee is rent. For the guard, the instructions, bandwidth, history and write fees come to under 0.008 XLM of the 37.86, using mainnet's config settings. An upload pays code rent for mainnet's minimum persistent TTL of 2,073,600 ledgers. The contracts then extend their code to 3,110,399 ledgers (the network maximum minus one) when they are constructed and on register. That costs up to half the upload fee again, because rent is linear in ledgers.

**With the 65 XLM limit, `--live` refuses to start.** Ways forward:
- raise `MAX_FEES_XLM` to about 100 XLM;
- or extend code less far on mainnet, for example only to the TTL an upload already gives, and leave the rest to the keeper's daily TTL pass. That is a contract change, and the testnet build would need it too.

## Funding the key

The key does not exist on mainnet yet. A new Stellar account has to be created with a `create_account` operation and needs a minimum balance of two base reserves, 1 XLM ([lumens](https://developers.stellar.org/docs/learn/fundamentals/lumens), [operations](https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations)). A plain payment to an address with no account fails with "The receiving account does not exist."

- **NEAR Intents 1Click:** Stellar XLM is a supported destination (`/v0/tokens` has a `"blockchain":"stellar","symbol":"XLM"` entry), and Stellar has no swap minimum ([swap limits](https://docs.near-intents.org/resources/swap-limits.md)). But neither the [1Click docs](https://docs.near-intents.org/near-intents/integration/distribution-channels/1click-api) nor the [OpenAPI spec](https://1click.chaindefuser.com/docs/v0/openapi.yaml) say whether it sends `create_account` to an address with no account. Do not use it to create the account.
- **Binance XLM withdrawal (the route to use):** pick the Stellar network and leave the memo empty, since this is a personal wallet. Binance's own help pages do not document account creation. So first withdraw a small amount, then open the address on [stellar.expert](https://stellar.expert/explorer/public). Check that the account exists and that its first operation is `create_account` before sending the rest. If the first withdrawal does not create the account, it cannot have arrived as a plain payment, because Stellar rejects those; ask Binance support where it went before you send more.
- **How much:** 1 XLM minimum balance + 0.5 XLM for the USDC trustline + 60 XLM collateral + the fees above, about 160 XLM for a limit of about 100 XLM. That stays under the 200 XLM stop. The collateral, the trustline reserve and the unused fee margin come back at the end; the rent does not.
