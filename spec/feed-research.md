# Native feed candidates

Research snapshot for 12 December 2026. Each pair gives the ADA value of one whole token. The [deployed native feed](../deployments/preprod.json) is **tMIN/ADA on Preprod**. The [read-only mainnet catalogue](../README.md#explore-mainnet-pools) covers 12 pools. The order below is for evaluating future on-chain publication.

## Recommended order

1. **Evaluate NIGHT/ADA and USDM/ADA first.** They had the most consistent trading in this sample. NIGHT provides a local price that can be checked against an external cross rate. USDM gives ADA borrowers and lenders a local stablecoin valuation.
2. **Add USDA/ADA to the shortlist.** It ranked third for activity. Its longest run of empty half-hours lasted two hours, so measure how often applications would have to wait for a trade.
3. **Keep MIN/ADA, iUSD/ADA and LQ/ADA in scope.** MIN is the [build spec's example](../dwelt.md#2-what-dwelt-is-plainly). All three fit the same design, but their pools went seven to eight hours without recorded volume. Start with monitoring and a comparison against independent prices.
4. **Investigate IAG, SNEK, DJED and STRIKE for specific integrations.** [Liqwid's token analysis](https://gov.liqwid.finance/t/cnt-analysis-for-liqwid/1875) and the [STRIKE/ADA market proposal](https://gov.liqwid.finance/t/launch-an-isolated-strike-ada-market/2006) give examples of demand. ASCEND and RISE also surfaced in the activity screen. Confirm a use case and issuer identity before prioritising them.
5. **Keep USDCx/ADA on watch.** The Minswap pool had volume in 98 of 336 half-hours. A separate [SundaeSwap check](#usdcx-on-sundaeswap) also found long gaps. A USDCx/USD price would require a second price source.

## Mainnet pool activity

The sample covered 40 ADA pairs from the 100 most liquid verified Minswap V2 pools returned by the [Minswap API](https://docs.minswap.org/developer/minswap-apis). The table ranks the 14 most active by the number of half-hours with volume. Reserves show the ADA side of each pool around 07:13 UTC, rounded to whole ADA. Pair links open the sampled output transaction. Weekly counts link to the pool's candles.

Both periods end at 07:00 UTC on 12 December 2026. The daily sample has 288 five-minute windows and the weekly sample has 336 half-hour windows. A window counts once if its reported volume was positive. The last column measures consecutive complete half-hours with zero volume. These counts describe one pool and cannot establish feed uptime, trade count or the exact time between swaps.

| Pair | ADA reserve | Active 5 min, 24h | Active 30 min, 7d | Longest empty run, 7d |
|---|---:|---:|---:|---:|
| [NIGHT/ADA](https://cardanoscan.io/transaction/a95d9e2c69ed2d3a4a417880cd67c1f63b73acbb3d121580a8687cce7dc54085 "Pool output 1") | 5,348,360 | 165 | [328](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4ce74c52975908a612d5ce68327040d449aae99f8b463bb6de046a1b23c5713169/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 30m |
| [USDM/ADA](https://cardanoscan.io/transaction/a424609dcba4ac015143f05d928d0f307a21f8cecccb043d4930ba12f7f2acd0 "Pool output 1") | 2,436,847 | 115 | [310](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c7dd6988c5a86693c76aeec1ea94afa41770be0de21a775ca7a2a1eabdb6a0171/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 1h |
| [USDA/ADA](https://cardanoscan.io/transaction/bded478c5658a8a20778efbc51a1105f45ff149f2c7b2c668a85d70c44e6ab98 "Pool output 1") | 2,211,688 | 48 | [256](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4cee5cfbc5b0dc10c873a0bcc69e49b9af21b899f59337a894874c6b596c2da136/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 2h |
| [IAG/ADA](https://cardanoscan.io/transaction/d31e63811386044bb4c0c4f53de84171ec05825cc2a9aa529bfcee7d64b58cfd "Pool output 1") | 513,069 | 33 | [175](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c7b12f25ce8d6f424e1edbc8b61f0742fb13252605f31dc40373d6a245e8ec1d1/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 5h |
| [SNEK/ADA](https://cardanoscan.io/transaction/a8eba92f5640f1df936f40339f5a83eb39d8db53fe131d716d04ab1914e9ddde "Pool output 1") | 1,959,003 | 15 | [162](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c2ffadbb87144e875749122e0bbb9f535eeaa7f5660c6c4a91bcc4121e477f08d/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 6h |
| [ASCEND/ADA](https://cardanoscan.io/transaction/4a3d94d84a00f67beeee8e5039214a9af1f799beffb764262adf07cd7954beb9 "Pool output 1") | 1,245,510 | 16 | [158](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4ce66195788208dcd363edb600eaf2331019e3599baba645d81d61ef060c82d861/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 6h |
| [MIN/ADA](https://cardanoscan.io/transaction/343fbe141411ae330692c82d9b77480135b9677be1f41706595ae9b0bf295176 "Pool output 1") | 3,196,167 | 21 | [155](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c82e2b1fd27a7712a1a9cf750dfbea1a5778611b20e06dd6a611df7a643f8cb75/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 7h |
| [DJED/ADA](https://cardanoscan.io/transaction/aa1ae1e9477cf455287aede767bc0e29e154bad5f409348953d092d201156517 "Pool output 1") | 480,701 | 15 | [145](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4ca939812d08cfb6066e17d2914a7272c6b8c0197acdf68157d02c73649cc3efc0/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 6h 30m |
| [STRIKE/ADA](https://cardanoscan.io/transaction/d5cd86b3f041cbc98231ac6e98f40be69d5ad83e114d7d9f8f4068cc66b7dd36 "Pool output 1") | 1,414,464 | 29 | [142](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c73e1518e92f367fd5820ac2da1d40ab24fbca1d6cb2c28121ad92f57aff8abce/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 6h |
| [iUSD/ADA](https://cardanoscan.io/transaction/44aaed6e216480eada1637b6536964c2c1a48df2270954932db694538a32c3ce "Pool output 1") | 482,523 | 14 | [140](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c452089abb5bf8cc59b678a2cd7b9ee952346c6c0aa1cf27df324310a70d02fc3/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 7h 30m |
| [LQ/ADA](https://cardanoscan.io/transaction/3de74b50ebdd0b6873e62c06b94b54513d0debf756b96d574b3436c0e0b903df "Pool output 1") | 251,462 | 9 | [112](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c6263e0101384dace4d7a8dadf0e6d45c8d43c8872604118ee82e3f2212934917/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 8h |
| [RISE/ADA](https://cardanoscan.io/transaction/f883dce079ddcf31ea9ca7a6e2d5eaaf86ecaaa22835e112998a807867cca719 "Pool output 1") | 591,122 | 9 | [111](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c12f550ab6b69859eeb660a8e13e7a0e71773861120346d69fc375a93cfb34b09/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 16h 30m |
| [USDCx/ADA](https://cardanoscan.io/transaction/624528016b4bd7fe0c70fe2507b3ba4606b973d51a140a72baa7e5f9c8528c74 "Pool output 0") | 451,656 | 7 | [98](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c4c414a51eac26e5f913a91265c2882e013e1d74dab9a5fe2f875f7df7c9bb4c1/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 7h |
| [WMTX/ADA](https://cardanoscan.io/transaction/2aa9327795731b461ba910f10b4959059dd1d6b391a313bf8c8a87c72138c2fd "Pool output 1") | 263,677 | 16 | [68](https://api-mainnet-prod.minswap.org/v1/pools/f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c686db0c143a3a2cc19099d8909e315c4ed761a6ac5a3c5998c651d5e9d3cb253/price/candlestick?interval=30m&limit=400&start_time=1796454000000&end_time=1797058799999) | 19h |

For each pool, we queried the unspent LP asset outputs on Cardano mainnet and checked the [pool address and authentication policy](../off-chain/src/pool-source.ts), LP identity, token pair, datum reserves and backing balances using [Dwelt's pool reader](../off-chain/src/pool.ts). Each of the 40 had one matching output at the time of the check. Of those, 39 exceeded the default depth. COPI held 17,542 ADA. The activity counts come from complete, timestamp-ordered Minswap series and are used only for this research. Dwelt's native validator reads Cardano reserves directly.

## Pyth coverage

The [Pyth Pro registry](https://pyth.dourolabs.app/v1/symbols) contained 837 crypto instruments among 4,128 entries on 12 December. None quoted a price in ADA. The [symbol metadata](https://docs.pyth.network/pro/symbology-reference) distinguishes the instrument, asset description and publication state.

| Question | Finding |
|---|---|
| Is there direct overlap? | ADA/USD, BTC/USD and ETH/USD were listed as stable. These USD markets are a lower priority for Dwelt's native pool work. |
| Is NIGHT/ADA available? | NIGHT/USD and ADA/USD were listed as stable. Divide USD per NIGHT by USD per ADA at comparable timestamps to get a reference in ADA per NIGHT. A Dwelt TWAP measures the [NIGHT](https://midnight.network/night) market on Cardano directly. |
| Is USDCx/USD available? | No direct match. USDC/USD prices the backing asset. [Circle's xReserve](https://www.circle.com/blog/usdcx-on-cardano-now-available-via-circle-xreserve) explains the backing. A local discount or premium can still occur. Multiply ADA per USDCx by USD per ADA for a composite, and expire it when either input expires. |
| Can we rely on ticker matches? | SNEK/USD was inactive. Inactive USDM/USD and USDA/USD described Mountain Protocol and Angle respectively. Cardano's [Moneta USDM](https://moneta.global/policy-id/) and [Anzens USDA](https://cardanoscan.io/token/fe7c786ab321f41c654ef6c1af7b3250a613c24e4213e0425a7ae45655534441) have distinct identities. |

The [existing signed Preprod feeds](README.md#additional-preprod-feeds) attest to mainnet data through a publisher. The native design verifies a pool on the same network as the feed. A mainnet pool cannot serve as a Preprod reference input.

## USDCx on SundaeSwap

The signed USDCx/USD publisher uses [SundaeSwap V3](../off-chain/src/pool-source.ts) and a signed ADA/USD price. We queried the pinned pool NFT's transaction history through [Koios](https://api.koios.rest/) for the same week, including the preceding 15 minutes, and checked the results in daily batches.

The index recorded 1,283 transactions in the week. We allowed 15 minutes of freshness after every transaction, counted overlapping seconds once and included only time inside the week. Even if every transaction updated reserves immediately, the pool could cover at most **380,937 of 604,800 seconds (63.0%)**. For example, there was a gap from [02:14:23](https://cardanoscan.io/transaction/10df8ecca92b1be1cc746c4de293ae86a2450c2a626ede5e8e81ce3cbac3bf2b) to [04:06:32 UTC](https://cardanoscan.io/transaction/d3a4c971b25b354f07e845fd73c559201d83f751d2cc58e086870d28a42e278c) on 12 December. The [publisher](../off-chain/src/pool-publisher.ts) also needs sufficient reserve changes, a fresh ADA/USD report and time for confirmation.

## Preprod depth check

The [default Settings](../off-chain/src/settings.ts) require 50,000,000,000 lovelace on the ADA side, or **50,000 test ADA**. The [validator](../on-chain/validators/feed.ak) checks the configured minimum at registration and on observation. For each test label we took the largest authenticated Minswap V2 pool we found and rounded to whole test ADA. All four fell short. Their latest outputs predate the entire measurement week. Testnet and mainnet assets have separate identities and liquidity.

| Test token | Test ADA | Shortfall | Last pool output, 2026 |
|---|---:|---:|---|
| [NIGHT](https://preprod.cardanoscan.io/transaction/d4615a4c3f971a0032ebcde30c7fdf95e044bcaa28313f251c5fe6bc8f50bcd5 "Pool output 1") | 48,918 | 1,082 | 21 Nov |
| [DJED](https://preprod.cardanoscan.io/transaction/ecc66bedf1da362535c36b7ee377e9db09a10f1cbb2d0933422acd8c590af1e2 "Pool output 2") | 47,123 | 2,877 | 26 Nov |
| [tiUSD](https://preprod.cardanoscan.io/transaction/92639ff7433f2d00d92e319fca0083d145d991e2e04a05d9bf9940118d01a626 "Pool output 2") | 28,535 | 21,465 | 26 Nov |
| [USDCx](https://preprod.cardanoscan.io/transaction/76c336432bc43976bd380132f4061224952c15b7f02509d26032109bafbc661c "Pool output 1") | 25,985 | 24,015 | 1 Dec |

The lending demo uses [tMIN/ADA](https://preprod.cardanoscan.io/transaction/8b1307bcbe8706e727ab0f2506acc258e43c0ca89f5055753330b13f8685c942). The [tUSDM pool](https://preprod.cardanoscan.io/transaction/0c72ff610689ec3ebb6bcb78711ec06d21039aecd49970750aeaf7ba9f99ace8) held 382,999 test ADA and recorded only six reserve changes in seven days. Dwelt [registered tUSDM/ADA](https://preprod.cardanoscan.io/transaction/3eef5f15fbc5a2d4e5bb57415b1f06798f2e5e696746bc1cdbcde4ce8c2a94a8) on 12 December 2026 with [six token decimals](https://preprod.cardanoscan.io/transaction/40d35fc3edea7a66c5e54770da1ef3b843d13b4939f7ac3a3d1270ca503a636a), test ADA as quote and the same 50,000 test ADA depth floor. Its [manifest](../deployments/preprod-tusdm.json) pins a separate Settings instance and feed NFT. The pool can stay flat even when observations are fresh.

## Cost of native publication

The read-only mainnet catalogue submits no transactions. Hosting and data providers can still incur costs. To estimate on-chain publication, we measured 100 consecutive tMIN/ADA updates on Preprod between [00:32:18](https://preprod.cardanoscan.io/transaction/d95a9eac37f12a6ee4ee13043894ba8e2a0932d520bfcb982786d0fbd8e2e46e) and [07:41:41 UTC](https://preprod.cardanoscan.io/transaction/7e2ffc3b10da502d0f2b7d61984479b513a94c475161051ca33d540092ead71a) on 12 December 2026. Mean fee was 0.50029485 test ADA. The 99 intervals averaged 260.23 seconds. [Mainnet epoch 673](https://api.koios.rest/api/v1/epoch_params?_epoch_no=673) and [Preprod epoch 331](https://preprod.koios.rest/api/v1/epoch_params?_epoch_no=331) had matching byte, fixed, memory and step fee parameters.

| Separate updates at the observed cadence | One pair | Twelve pairs |
|---|---:|---:|
| Estimated fees per day | 166 ADA | 1,993 ADA |
| Estimated fees per 30 days | 4,983 ADA | 59,797 ADA |
| One-time fees for separate Settings and registration | 0.757 ADA | 9.081 ADA |
| ADA held in separate Settings and feed outputs | 18 ADA | 216 ADA |

Recurring fees equal seconds in the period divided by mean interval, multiplied by mean fee and pair count. The initial amounts come from [Settings creation](https://preprod.cardanoscan.io/transaction/726ceea16e51e6bd4d872a8d164eb5ba42d27bc45ac89d07d90b40ed6281454e) and [registration](https://preprod.cardanoscan.io/transaction/0eb58bc3fd8e1f816f07ef8e41404953458a230268abed16cd498451aea215dc). Each pair holds 15 ADA in its feed output and a standalone Settings output holds 3 ADA. Treat these balances as committed capital. The estimate excludes hosting, provider charges, failed attempts and wallet operating reserves. Actual [Cardano transaction fees](https://developers.cardano.org/docs/learn/core-concepts/fees/) vary with transaction size and execution. Measure batched updates and reference scripts on Preprod before budgeting for a paid launch.

### Reference script measurements

On 12 December 2026 both Preprod keepers switched to a reusable validator output. Each row compares consecutive confirmed transactions for the same feed. The pool, Settings, warm-up and sampling rules stayed the same.

| Pair | Attached script | Referenced script | Fee decrease | One-time publication fee | Held in script output |
|---|---:|---:|---:|---:|---:|
| tMIN/ADA, full history | [0.501505](https://preprod.cardanoscan.io/transaction/9aa10893b629bfe697584d09d54b1ee704df6544c4af3dc99f42a7c8da83a673) | [0.367846](https://preprod.cardanoscan.io/transaction/04a9019adaf6d494c4a8050e464131f7783cc7fe24bb28bef6d576dc7a52876a) | 26.7% | [0.378109](https://preprod.cardanoscan.io/transaction/13740a0ed995f1f231c3088d9be8a78f98c57aa34cc7bb1f6f703adf36d13133) | 21.537070 |
| tUSDM/ADA, warm-up | [0.450929](https://preprod.cardanoscan.io/transaction/cce24b137d27fb5d5e9d917393b298a27e10506871163ff8c241d3b1ad677222) | [0.317061](https://preprod.cardanoscan.io/transaction/fca5fc20832d4b44193b39d7ee5061a6160f3fbfbca67d5dbbb04be22d81a94c) | 29.7% | [0.378373](https://preprod.cardanoscan.io/transaction/1fd477f55ea61df295899e1831ed28d12e66e023b5a30d1bd252a080ca8a6978) | 21.562930 |

Amounts are test ADA. Transaction size fell from 6,296 to 1,565 bytes for tMIN and from 5,513 to 776 bytes for tUSDM. The script output stays with the keeper while the reference is in use. The one-time publication fee would be covered after three updates at either observed saving.

We matched the first 36 confirmed reference-script updates for each feed against Koios by transaction hash and confirmation time. The sample includes 35 intervals per feed. Fees are in test ADA. The last column counts seconds between a feed's six-minute expiry and the next confirmed update. A monitor can also report a stale price while a confirmed update is still being indexed.

| Pair | First and last confirmation on 12 December (UTC) | Mean fee | Mean interval | Expiry gaps on chain |
|---|---|---:|---:|---|
| tMIN/ADA | [09:35:59](https://preprod.cardanoscan.io/transaction/04a9019adaf6d494c4a8050e464131f7783cc7fe24bb28bef6d576dc7a52876a) to [12:12:06](https://preprod.cardanoscan.io/transaction/8db405e6586b9ab60029b7f235b7e8eb1d3f3f6dc680f6842dcb2d117f51f2f5) | 0.367430 | 267.63 s | 69 s |
| tUSDM/ADA | [09:30:23](https://preprod.cardanoscan.io/transaction/fca5fc20832d4b44193b39d7ee5061a6160f3fbfbca67d5dbbb04be22d81a94c) to [12:07:17](https://preprod.cardanoscan.io/transaction/42bfa6cce29f9e08cba88514ca6b41197c0f775eedaa00d17f47c567d13e3ea8) | 0.330479 | 268.97 s | 19 s and 111 s |

The tMIN mean fell 26.6% from the earlier 100-update sample. Extrapolating the measured fee and cadence gives about 3,559 ADA per pair per 30 days. tUSDM was still filling its history, and its transaction size grew from 776 to 1,153 bytes. Use full-history measurements for budgeting. Both samples precede the keeper change that submits immediately after signing. Measure longer runs, confirmation gaps and batched transactions before committing to mainnet.

## Before an application relies on a pair

Verify the exact token policy, name, decimals, pool and feed identity. Measure depth through time, independent price divergence, reserve changes and confirmed observation ages over a longer period. [A fresh observation can repeat unchanged reserves](README.md#native-oracle-implementation). Set separate limits for observation age and market inactivity, then test how the consumer behaves through gaps and recovery. Size any exposure against executable liquidity and manipulation cost. [Liqwid's proposed risk framework](https://gov.liqwid.finance/t/liqwid-risk-framework-for-cardano-native-tokens/1386) discusses liquidation liquidity. Dwelt's 50,000 ADA default is only an initial screen.
