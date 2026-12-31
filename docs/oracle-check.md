# Oracle check

From the [README](../README.md#oracle-check).

Parachute compares a pool's oracle with the market and warns when they disagree. It is a warning only: a rescue keeps following the pool's own oracle, because that is the price Blend liquidates on.

Why: in its DeFi security standards, the Stellar Development Foundation tells teams to "[t]rust no single price feed for liquidation decisions if you can avoid it" ([SDF](https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices)). The YieldBlox pool shows what one feed can do: on 2026-02-22 an attacker pushed USTRY from about $1.06 to about $107 on Stellar's own exchange, the pool's oracle passed that price on, and the pool lost over $10 million ([BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain); also [Rekt](https://lumenloop.com/news/yieldblox-rekt) and [Blockaid](https://www.blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack)). The DAO then froze the pool ([proposal 40](https://lumenloop.com/governance/freeze-yieldblox-pool)). That pool ran on Blend's older v2 deployment, which is now closed ([which Blend](../README.md#which-blend)). A borrower cannot change their pool's oracle, but they can be told when it drifts.

The check ([packages/core/src/oracle-check.ts](../packages/core/src/oracle-check.ts)) reads XLM and USDC from the providers on [SDF's list](https://developers.stellar.org/docs/data/oracles/oracle-providers), drops stale prices, and takes the median. More than 5% off is a warning. With fewer than two fresh prices it gives no verdict. Read on 2026-12-30 at 21:03 UTC:

| Provider | How it is read | Testnet | Mainnet | XLM and USDC on testnet | XLM and USDC on mainnet |
|---|---|---|---|---|---|
| Reflector | SEP-40 `lastprice` | [`CCYOZJCO`](https://stellar.expert/explorer/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) | [`CAFJZQWS`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN) | $0.10607, $0.99996 | $0.10607, $0.99996 |
| RedStone | SEP-40 on mainnet, its multi-feed adapter on testnet | [`CBIHT4HV`](https://stellar.expert/explorer/testnet/contract/CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3) | [`CBMGLKUQ`](https://stellar.expert/explorer/public/contract/CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF) | $0.10615, $0.99987 | $0.10614, $0.99989 |
| Chainlink | `latest_round` on one proxy, not SEP-40 ([feed ids](https://docs.chain.link/data-feeds/price-feeds/addresses?network=stellar)) | [`CBUF6IAD`](https://stellar.expert/explorer/testnet/contract/CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4) | [`CDQBHEUG`](https://stellar.expert/explorer/public/contract/CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ) | $0.10620, $0.99980 | $0.10622, $0.99979 |
| Pyth | a verifier for signed updates; it stores no price | [`CAYFT5JE`](https://stellar.expert/explorer/testnet/contract/CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52) | [`CACZ3GBA`](https://stellar.expert/explorer/public/contract/CACZ3GBAKUPIAFRILUFO27J5RUH5GJ2VSJ46LP6GJYSKGDRTQ5MS3HCH) | nothing to read | nothing to read |

You see it in three places:

- **/protect:** a line on the dashboard when they agree, a boxed warning when they do not, with every price and its age.
- **Telegram:** "your pool's oracle disagrees with the market by N%", limited like the other [alerts](alerts.md).
- **`npm run live-risk -- --oracle`:** Blend's mainnet pool Fixed v2.1. On 2026-12-30 it agreed with the median on XLM and USDC to within 0.1%. Its XLM price was Reflector's, with the same timestamp.

**On testnet the warning is expected.** The demo oracle is set by hand and crashed on purpose (XLM sits at $0.30 between crashes), and Blend's TestnetV2 pool uses a mock oracle (XLM at $0.42), so both are far from the market price of about $0.11. On those two pools it is no risk, so /protect shows it as a plain note, and the bot sends it once per subscription and says why when you `/watch`.

It checks XLM and USDC only, so it would not have flagged USTRY itself.
