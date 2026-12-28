# Testnet deployment

Run `b09d84c2780d723c`, deployed 2026-12-23. On 2026-12-24 the security fixes redeployed the guard, the rescue delegate and the demo accounts, and upgraded the demo oracle in place with its admin `upgrade` ([2a517fc1](https://stellar.expert/explorer/testnet/tx/2a517fc13b3638e95dc3848114a4c3c6e6b5f9637db00d0deb0a6102fba6bece)), keeping the pool, backstop and assets. Source: [testnet.json](testnet.json).

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard | [`CA6PJV54ER3EERAHDHTHTM73XEGNVQ5XVOWY3DRTRC34BNA53Y5A3KDK`](https://stellar.expert/explorer/testnet/contract/CA6PJV54ER3EERAHDHTHTM73XEGNVQ5XVOWY3DRTRC34BNA53Y5A3KDK) |
| rescue_delegate | Parachute rescue delegate | [`CC5575PKPDBHD36V3VI5EAOYEHCIG67WEMOVR3W3L6QNZZZRN5SHR2JV`](https://stellar.expert/explorer/testnet/contract/CC5575PKPDBHD36V3VI5EAOYEHCIG67WEMOVR3W3L6QNZZZRN5SHR2JV) |
| account | Parachute account, one per user | wasm `339a55478fa8947171cc0432672532f48bec62eafbf537ff792990bfa6c38299` |
| migrator | Moves a wallet's Blend loan into a Parachute account | [`CBRNMK5KSDWYYHAQN26VSBYJ4EPJ4AISRZNJBGWPPOJICBKHGWHSGSLA`](https://stellar.expert/explorer/testnet/contract/CBRNMK5KSDWYYHAQN26VSBYJ4EPJ4AISRZNJBGWPPOJICBKHGWHSGSLA) |
| pool | Blend v2.1 pool (our deployment) | [`CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA`](https://stellar.expert/explorer/testnet/contract/CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA) |
| pool_factory | Blend v2.1 pool factory (our deployment) | [`CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW`](https://stellar.expert/explorer/testnet/contract/CD63KS7T6JWYM7BFA4NK3AH3WO6UIM76LY546LXGOIGADRILXQWK4HOW) |
| backstop | Blend v2.1 backstop (our deployment) | [`CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4`](https://stellar.expert/explorer/testnet/contract/CDVQHSU4A73LUMYVCXUSQBHBTMNU2WFY25ZAHMC6CEINY4KMPHABDWP4) |
| demo_oracle | Demo SEP-40 oracle | [`CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ`](https://stellar.expert/explorer/testnet/contract/CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ) |
| mock_comet | Mock backstop LP token | [`CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N`](https://stellar.expert/explorer/testnet/contract/CDBS7K5WBIQG7CL35NMBJQFB6LB6NASMLGJKVAH5KXD6VTNKCG23E73N) |
| PUSD | Test debt asset (SAC) | [`CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2`](https://stellar.expert/explorer/testnet/contract/CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2) |
| PBLND | Test BLND (SAC) | [`CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV`](https://stellar.expert/explorer/testnet/contract/CBDL5FIG6VEI2ZQKXJXIHJJ6BZKYPGUZOZMNFDIPOPW3NAOGTCDXY2NV) |

On Blend's own TestnetV2 pool ([blend-utils testnet.contracts.json](https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/testnet.contracts.json)), a second guard and delegate built from the same code:

| Contract | What | Address |
|---|---|---|
| guard | Parachute guard for TestnetV2 | [`CAAV7SJK3S2DND72OKTKON2LFFEZZAEAJ25U6EG2HILHYSP2UEB3OE4P`](https://stellar.expert/explorer/testnet/contract/CAAV7SJK3S2DND72OKTKON2LFFEZZAEAJ25U6EG2HILHYSP2UEB3OE4P) |
| rescue_delegate | Parachute rescue delegate for TestnetV2 | [`CBW6BRLVHYAAUFYTGLW3TOS6BY3XBOHMT55Z7SACBNLQWG62B64IPDPW`](https://stellar.expert/explorer/testnet/contract/CBW6BRLVHYAAUFYTGLW3TOS6BY3XBOHMT55Z7SACBNLQWG62B64IPDPW) |
| migrator | Migrator for TestnetV2 | [`CALLIIRAWNEZMARNYJ4LO7CI44CEP5RLZPMBX37IAMUZTZDVH4ODPH26`](https://stellar.expert/explorer/testnet/contract/CALLIIRAWNEZMARNYJ4LO7CI44CEP5RLZPMBX37IAMUZTZDVH4ODPH26) |
| pool | Blend TestnetV2 pool | [`CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |

To check that the deployed code is this code: `npm run verify:wasm` (it rebuilds every contract and compares it with what is deployed).

The other files here: [public-keeper.json](public-keeper.json) lists the two public keepers and [break-targets.json](break-targets.json) the two accounts [/break](https://sohamjuneja.github.io/parachute/break/) attacks.
