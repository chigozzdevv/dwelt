# Protocol specifications

[Dwelt's build spec](../dwelt.md) defines the permissionless pool oracle. It is the protocol acceptance specification. The application at `/demo` is a perpetual market consuming a pinned feed.

## Native oracle implementation

The native oracle uses the `native` validator in `on-chain/validators/feed.ak`. Its datum and parameter shapes match the existing `feed` validator. New standalone feed manifests carry `feedVersion: "native"` and the explicit network. Existing manifests retain their original script identity and transition rules.

The build spec's type sketches map onto the existing schema. `PoolSource` additionally pins the exact base, quote and pool LP identity. `FeedDatum.pending_price` and `last_obs` represent the latest pending sample and its time. Registration initializes that pending price from the authenticated spot. Native warm-up requires two subsequent samples before that initializer can be outvoted. `last_obs_upper` records the preceding transaction's validity upper bound. Each accepted observation confirms a target, so `last_obs` also supplies the elapsed confirmation time for the native clamp. These representations retain the existing blueprint interface.

| Build-plan component | Implementation |
|---|---|
| Types and pool identity | `on-chain/lib/schema.ak`, `on-chain/lib/source.ak` |
| Observation and averaging | `on-chain/lib/history.ak`, `on-chain/validators/feed.ak` |
| Consumer read, anchor, cost estimate | `on-chain/lib/reader.ak` |
| Register, observe and read SDK | `off-chain/src/oracle.ts`, `off-chain/src/pricing.ts` |
| Keeper and standalone commands | `off-chain/src/native-cli.ts` |
| Economic attack fixture and reporter challenge | `on-chain/validators/pool.ak`, `off-chain/src/test-pool.ts` |
| Consumer demonstration | Existing native perp, with real-swap integration scenarios |
| History archive | `off-chain/src/native-history.ts`, `off-chain/scripts/backfill-feed.mjs` |

The native reader returns TWAP, confirmed price, quote reserve depth, last observation time, confirmation count, effective averaging window and exact assets. `anchor_ok` checks a positive reported price against the TWAP within a nonnegative basis-point limit. `cost_to_move` estimates the spec's constant-product arbitrage loss in quote atomic units. It excludes fees and depends on arbitrage restoring the pool price after each push.

Native observations apply the median during warm-up, then apply the specified movement limit using elapsed time. Warm-up requires at least two observations even when Settings request fewer. The final warm-up confirmation seeds the first consumable checkpoint, so a complete averaging window must accumulate after warm-up. Initial and recovery samples cannot contaminate a usable TWAP.

Four further safeguards refine the original build plan. Each observation starts after the previous transaction's upper validity bound plus the minimum gap. Freshness must cover the consumer's entire transaction interval. An averaging checkpoint may overshoot the requested window by at most that window. An excessive observation gap resets the history and starts warm-up again. These rules prevent overlapping samples, an expired transaction using a previously fresh price, misleading averaging durations and unlimited movement after downtime. Below the reset threshold, the accumulator carries the last confirmed price over time between observations.

Settings govern observations and can pause their publication. Consumer read limits remain pinned by each integration. An unchanged pool can be observed again. Observation freshness measures when the pool was sampled, and does not establish when its market price last changed.

The existing `feed`, `tracked`, signed publisher and perpetual validators retain their existing interfaces. Build `blueprint/plutus.json` with `just build-on-chain`. Consumers use that blueprint and the standard `.env` connection keys.

## Signed feed and perpetual specifications

The specifications below describe the previously implemented signed feeds and application paths. Their publisher authorization is part of their trust model. They do not establish the pool oracle's permissionless price provenance.

## Dwelt

Dwelt publishes Cardano price feeds. The primary ADA/USD perpetual market reads Dwelt's signed spot report for settlement. Dwelt also maintains time-weighted price history from Cardano pools and supports a separate pool-derived market.

## Direct ADA/USD market

Dwelt reads executed fiat ADA/USD trades from Coinbase, Bitstamp and Kraken. At least two venues must provide observations no more than 120 seconds old. All eligible prices must agree within 50 basis points. The publisher uses the midpoint of two prices, rounded to microdollars, or the median of three. It can use the two newest eligible trades after that agreement check when an earlier trade would keep the report from advancing or leave less than 75 seconds for a new confirmation. The oldest included trade sets the 120-second expiry. If neither selection leaves 75 seconds, the operator can still publish an advancing report with at least 30 seconds left. Every included venue's trade ID, timestamp and microdollar price is retained in the inline report. The publisher signs the market observations. Aiken verifies the publisher signature and the report transition, while exchange evidence is collected and checked off-chain.

The publisher's one-shot `AD` token identifies the authenticated report. Updates preserve the token and ADA deposit, require a strictly newer original observation, and use the remaining report lifetime for the publication transaction's validity interval. The keeper records the signed transaction before submission and checks the current on-chain report before replacing it. The market pins the reference output's exact script and token, checks that the report covers the entire trading transaction, and converts microdollars to its 12-decimal settlement scale. Its effective expiry is the earlier of the publisher's expiry and the market's maximum observation age. The existing size, leverage, maintenance and ADA settlement rules apply. After a provable outage, either participant can refund posted collateral using the canonical expired report.

The direct market’s Trade chart uses confirmed ADA/USD reports from the publisher pinned by that deployment. The default step line starts each mark at its Cardano block confirmation time and ends it when a new report replaces it or its effective expiry arrives, whichever comes first. If the next confirmation arrives after expiry, the gap stays blank. The source trade timestamps determine freshness. Block confirmation determines when the mark could first be used for settlement.

The candle view groups marks that were usable at confirmation by their confirmation time. Open and close are the first and last usable marks in each interval, and high and low are the largest and smallest. Intervals without a usable mark have no candle. The ticket shows the last confirmed mark with a stale label after expiry. Opening, closing and liquidation require a fresh Dwelt report. Earlier pool-derived deployments retain their original script addresses and remain accessible at `/demo?market=pool`.

In the 24 hours ending December 11, 2026 at 02:50 WAT, both Coinbase and Bitstamp recorded a trade in 1,153 of 1,440 minutes, and both had traded in at least one of the two preceding completed minutes at 1,349 of 1,439 minute boundaries. With Kraken included over its available 719 closed minutes, at least two venues had trades in 680 minutes. These are historical market-activity measurements. Publisher uptime depends on delivery, exact trade agreement, and on-chain confirmation. [Coinbase candles](https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-candles) · [Bitstamp API](https://www.bitstamp.net/api/) · [Kraken OHLC](https://docs.kraken.com/api-reference/market-data/get-ohlc-data)

## Additional Preprod feeds

**BTC/USD and ETH/USD** use fiat trades from Coinbase, Bitstamp and Kraken and the direct spot validator. Each requires at least two fresh venues and applies the same 50 basis point agreement and 120-second expiry rules as ADA/USD. Each has a separate owner, one-shot seed, script address and singleton. Venue evidence includes the exact market pair, which the publisher and read-only client verify. The price is in microdollars per BTC or ETH.

**NIGHT/ADA and USDCx/USD** use dedicated `MP` singletons. Both use a 15-minute reserve-ratio TWAP ending at the latest eligible mainnet reserve change. The reader verifies the pool identity, predecessor links, asset pair, depth and at least two reserve changes at distinct timestamps. The signed evidence preserves the ordered pool output references, reserves and times. The validator recomputes the TWAP and requires each update to advance at least one source without moving either source backwards. Price integers use 12 decimals in whole-quote units per whole-base unit. Mainnet pool contents are authenticated off-chain and attested by the publisher because the report lives on Preprod.

- **NIGHT/ADA** uses the pinned Minswap V2 pool and publishes ADA per NIGHT. The last eligible reserve change expires after 10 minutes.
- **USDCx/USD** uses the pinned SundaeSwap V3 pool. Dwelt subtracts protocol fees from its ADA reserves and divides the authenticated ADA/USD reference by the USDCx-per-ADA TWAP. The validator checks the exact Dwelt ADA/USD singleton in a Preprod reference input and checks the arithmetic. The price expires at the earlier of the ADA/USD report expiry and 15 minutes after the last eligible pool change.

Both pool publishers wait for recent, sufficiently active reserves. Polling an idle pool cannot refresh it. New feeds start with `missing` status until the first valid publication is confirmed. A stale report keeps its original timestamps. Consumers choose the exact feed identity and check the price expiry before using it.

## Market

The ADA/USD market prices ADA in US dollars. Size, collateral, LP reserves, transaction fees and payouts are denominated in ADA. Every open consumes one LP offer. Margin belongs to that position. The local deployment uses a simulated six-decimal quote token and a simulated stablecoin/USD publisher. A public deployment requires an independently identified source for each leg on its own network.

### Price and risk

1. Read the Dwelt time-weighted average price from the pinned ADA/stablecoin pool feed. Both assets have six decimal places. Track the reference to the pool output, the sampled reserve ratio and the depth. A change to the pool output **and** its ratio or depth establishes that the reserves changed after the previous observation. Registration cannot establish that time. A keeper observing an idle pool cannot renew it.
2. Read the stablecoin/USD observation from the configured enterprise script address and singleton feed NFT. The market creator must verify the publisher binds that feed to the exact six-decimal quote token. The report gives microdollars per token, its original publication time and its expiry. Read both price legs in the same transaction. The pool observation, the witnessed reserve change and the USD report must all satisfy the configured age limits through the transaction validity interval.
3. Calculate USD per ADA as `floor(poolTWAP × stableUsdMicros / 1,000,000)`, retaining 12 decimal places. Size is in lovelace. The dollar P&L of a long is its ADA size times the change in USD per ADA. Convert that amount to ADA at the exit price. In integer arithmetic, lovelace P&L is `size × (exit − entry) / exit`, rounded toward zero. Reverse the sign for a short. Cap a loss at deposited margin and a gain at the isolated LP reserve. Pay margin plus bounded P&L to the trader and reserve minus bounded P&L to the LP.
4. Entry requires a trader signature, size no greater than the LP reserve, and size no greater than margin times the configured maximum leverage. Opening equity must exceed maintenance. The trader can close at a fresh mark or add ADA margin while stale. Any signer can liquidate when equity reaches the configured maintenance fraction of position size. Liquidation uses the same settlement and pays the same parties. The caller pays transaction fees.
5. The trader and LP can jointly refund the posted margin and reserve. Either participant can claim the same refund if the tracked feed's last observation upper bound, its last witnessed reserve change bound, or the FX publisher's stated expiry is at least one outage delay in the past. This emergency rule forfeits unrealized P&L for both sides. At least one canonical source output must remain available to prove the outage.

The local demo allows up to 10× entry leverage, uses 5% maintenance, and permits unilateral refunds after the configured 15-minute outage delay. Liquidation requires someone to submit a transaction. The demo has no funding payments or shared LP pool. Older token/ADA deployments retain their original contract and settlement rules.

## Oracle

1. **Register.** A one-shot seed identifies the feed NFT. The feed script parameters pin the pool credential, authentication token, asset pair and Settings identity. Registration checks the pool and creates the first observation.
2. **Observe.** Anyone can submit a transaction using the selected pool and Settings as reference inputs. The transaction preserves the feed NFT and commits the exact recalculated state. Its earliest validity time must be at least one observation gap after the previous observation's latest validity time.
3. **Record history.** Accumulate the previous confirmed price over elapsed time. The median of that price, the previous sample, and the new spot sample supplies the target. Clamp each update, store the new sample, and keep bounded checkpoints. A long observation gap starts a new history and warm-up period.
4. **Read.** The market pins the exact feed NFT. Entry and exit require positive TWAP data in the configured quote asset, sufficient history and observations, and freshness through the end of the transaction's validity range. Return the effective duration of the chosen checkpoint. An older checkpoint may give a longer average up to twice the requested window.

An observation reads one pool state. It establishes a price history for that pool, with freshness subject to keeper availability and chain confirmation. The dashboard displays pool spot and Dwelt's mark separately. The position price changes when a new Dwelt reading becomes available. The settlement transaction always recomputes its own mark against the read rules.

ContractsLibrary Settings governs observation limits and can pause feed registration and updates. Client trading controls also display the pause. The perp validator's freshness rule ages out existing reads when the keeper stops updating.

### Dwelt USD publisher

The publisher can run independently of a pool or market deployment. It pins the exact Cardano mainnet USDCx policy and token name and publishes its redemption-based USD reference. USDCx is backed 1:1 by USDC through Circle xReserve. The dollar leg depends on that redemption relationship and on the Dwelt publisher's signed report. The Cardano validator checks the signature and publication rules. Exchange executions are observed off-chain. [Circle xReserve and USDCx](https://www.circle.com/blog/usdcx-on-cardano-now-available-via-circle-xreserve)

The publisher reads USDC/USD trades from Gemini, Bitstamp and Kraken. At least two venues must have trades no more than 15 minutes old. All included prices must be within 50 basis points of one another. The rounded midpoint of two prices or the median of three is published in microdollars. The oldest included trade sets the report timestamp and its 15-minute expiry. The inline datum records each trade ID, original timestamp and price. Repeated polling cannot renew an observation. [Gemini trades API](https://developer.gemini.com/trading/rest-api/market-data) · [Bitstamp API](https://www.bitstamp.net/api/) · [Kraken trades API](https://docs.kraken.com/api-reference/market-data/get-recent-trades)

Initialization consumes the owner's seed and creates one `FX` token in a script output. The script address commits to the owner, seed, stablecoin and maximum age. An update must preserve the token and its deposited ADA, use a strictly newer observation, and fit fully within the report validity interval. The market reads that output using the existing FX datum format and pins its address and token. A Preprod or local publication exercises the write path for the mainnet asset reference. A market still needs a matching pool asset on its own ledger.

## Components

| Component | Responsibility |
|---|---|
| on-chain | Aiken feed, pool fixture, and perp validators with unit tests |
| blueprint | Generated CIP-57 script and parameter definitions |
| off-chain | Mesh transaction builders, deployment and keeper commands, and devnet lifecycle tests |
| off-chain/client | The landing page at / and the /demo app with Trade and LP views and CIP-30 wallet signing |
| devnet | Yaci lifecycle and indexer endpoints written to the shared .env |

The pool-derived ADA/USD chart uses composite marks observed during the current browser session. Its candles require observations of both legs. Legacy token/ADA charts use the feed's checkpoints. The browser reads chain data through the demo server, which keeps provider credentials server-side. Wallets sign locally. The chain stores market state.

## Testnet proof

The devnet integration test funds separate LP, trader and liquidator wallets. It opens a 50 ADA long with 5 ADA margin and a 60 ADA LP reserve at $0.98. A simulated stablecoin depeg lowers the mark to $0.92. A third wallet liquidates the long. The confirmed transaction pays 1.739131 ADA to the trader and 63.260869 ADA to the LP. A profitable short closes voluntarily. A separate position receives extra margin through an outage, then refunds its posted balances after the delay.

For a live ADA/USD deployment, the read-only `price-proof` command returns the price the market can use over a specific transaction validity interval. It checks the sampled pool's archived output against the stored reserves-derived spot and depth, and reports the tracked feed and FX output references, both publication bounds and the fixed-point scale. Public deployment additionally requires network-matched source identities, a funded operator and a compatible chain provider. The checked-in Preprod configuration is for MIN/ADA. [Minswap V2 specification](https://github.com/minswap/minswap-dex-v2/blob/main/amm-v2-docs/amm-v2-specs.md)

### Preprod ADA price sources

On December 11, 2026 (Lagos), the authenticated Minswap V2 pool held 382,972.082840 test ADA and 238,520.250717 tUSDM in its datum reserves. The test token's matching CIP-68 metadata declares six decimals. Dwelt's fixed-point source calculation returned 0.622813675994 tUSDM per test ADA. The two latest updates were 25 minutes apart on December 10, following an interval of more than 28 days. Keepers can observe the same reserves throughout an idle period. The last pool-output time and the keeper's last observation time measure different events. [Pool output](https://preprod.cardanoscan.io/transaction/499ba8ec9d7fe2429b49ac678e03bba278d17f559128d1982b6850ac8a8b3365) · [Previous update](https://preprod.cardanoscan.io/transaction/7ce8192ac25cc1c8e273ca35a4a0d8ed8733cdd868773ce1c305a9ff2e77a0b9) · [November output](https://preprod.cardanoscan.io/transaction/8bab6b571abb60ec5b213da01ce4bde1d7ca4f550f46ae554711792518edbf8d) · [Token metadata](https://preprod.cardanoscan.io/transaction/40d35fc3edea7a66c5e54770da1ef3b843d13b4939f7ac3a3d1270ca503a636a)

The documented Charli3 push feed still held its ADA/USD NFT. Its last price was 0.407740 USD per ADA, published December 14, 2025 at 10:17:39.510 UTC and expired 30 minutes later. Later activity at the same address included node updates. The aggregate price has its own timestamp and expiry. Charli3 reports that it ceased operations in May 2026. [Feed registry](https://docs.charli3.io/oracles/resources/networks/preprod#adausd) · [Aggregate output](https://preprod.cardanoscan.io/transaction/6f518a1d46d9bcb00ca0a62cf467e111fe27a66deaf294db4472b0fe46014f52) · [Operator notice](https://charli3.io/)

The tUSDM pool establishes a test-token exchange rate. The Charli3 USDM/USD publisher configuration identifies a different token on mainnet. Its newer Preprod report expired September 15, 2025. Using that report for this test token would assign its USD value to the wrong asset. The public ADA/USD market remains undeployed. [Publisher configuration](https://github.com/Charli3-Official/charli3-node-operator-setup/blob/main/preprod/usdm_usd_v3_config.yml) · [USDM/USD report](https://preprod.cardanoscan.io/transaction/457f788528f4e51a4bb045b89237a3b93574c707f4604e6b153a0336faef0e90)

### Mainnet ADA/USDCx pool cadence

In the 24 hours ending December 11, 2026 at 02:21:21 WAT, we followed the authenticated pool outputs and compared reserve balances. Coverage is the share of elapsed time a recorded reserve change was at most 120 seconds old. This is an upper bound for Dwelt because publishing and confirmation take time.

| Pool | Reserve changes | 120-second coverage | Longest interval between changes |
|---|---:|---:|---:|
| [Minswap V2](https://cardanoscan.io/transaction/31014cfdfe4bb17d0dd09cac8c384e537a8ebc58e000dbfd6aca6cfe6e1d2673) | 68 | 3.88% | 4h 22m 36s |
| [SundaeSwap V3](https://cardanoscan.io/transaction/dd5f629697bccccc6fc108a66d8cc627a69f2c7d7d5a3cc9b12e10268d4a6b29) | 129 | 14.02% | 1h 22m 56s |
| [CSWAP](https://cardanoscan.io/transaction/46545016d739c1e88c7f26c95db78811ae90caf4ca8e1b231ccda6f5ee68f0e8) | 2 | 0.28% | 6h 24m 30s |
| [WingRiders V2](https://cardanoscan.io/transaction/c2224dae11ae38879c09b9984c1235b1d3093b2db50df324cdd4b42df54380f8) | 0 | 0% | Entire window |

Taking a change from any of the four pools would cover 16.27% of the window. The longest stretch with no pool inside the freshness limit was 1h 20m 56s. CSWAP and WingRiders were below Dwelt's public minimum depth. Dwelt currently authenticates Minswap V2 pool datums. The other venues use different reserve representations and need dedicated readers. The measured cadence would leave the ADA/USD perp unavailable most of the day with the current age limit.

## Product hypothesis

Dwelt gives a consuming contract price history computed from its selected Cardano pool. The perp market demonstrates direct use of that price. A protocol or token sponsor could fund feed updates and monitoring for a specific pair. Measure the actual transaction fee and update cadence before quoting an operating cost or claiming an integration.

The [Cardano DevX Hackathon rules](https://alwaystrue.io/terms-hackathon) require an independently runnable Preprod frontend, deployed validators, and devnet end-to-end tests. The submission should identify the deployed scripts and distinguish the test fixture from an observed DEX pool.
