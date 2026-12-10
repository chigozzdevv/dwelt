# Dwelt

Dwelt is an on-chain Cardano price feed and a demo perpetual market that settles positions using that feed. A keeper submits pool observations. The Aiken oracle validator checks the source, timing, and state transition. The perp validator reads the resulting time-weighted average price (TWAP) directly.

## Market

The demo runs one ADA-quoted market. Margin, LP reserves, and payouts use ADA. Testnet trading can use the provided pool fixture. A Minswap V2 market uses a separately verified pool with the same datum layout.

| Action | On-chain rule |
|---|---|
| Add liquidity | Lock an ADA-only offer with the LP's payment key. Each offer can back one position. |
| Withdraw an offer | The LP signs and receives the full unfilled reserve. |
| Open long or short | The trader signs, consumes an offer, and adds margin. The validator reads the pinned feed for the entry price. The notional is at least one lovelace and at most the offer's reserve. |
| Add margin | The trader signs and increases margin. The rest of the position stays fixed. This action works while the feed is stale. |
| Close | The trader signs. The validator reads the same feed for the exit price and checks both payouts in the transaction. |

The position holds the trader's margin and the full LP reserve. Size uses the base asset's smallest unit, and price uses lovelace per base unit multiplied by 10¹². A long's raw P&L is `size × (exit price − entry price) / 10¹²`. A short reverses the price delta. P&L rounds toward zero, with the maximum loss capped at margin and the maximum profit capped at the LP reserve. Trader payout is margin plus P&L. LP payout is reserve minus P&L. Transaction fees are funded separately.

Effective entry leverage is the position value at entry divided by the trader's posted margin. The validator requires positive margin and caps entry exposure at the reserve of the selected LP offer. It has no configured leverage multiple or maintenance-margin threshold. Adding margin keeps the size and entry price fixed.

The testnet market uses isolated offers and trader-initiated settlement. Its LP reserve remains locked until the trader closes with a fresh feed. Production use requires an explicit recovery and liquidation design and evidence that the source and keeper cadence suit the market.

## Oracle

1. **Register.** A one-shot seed identifies the feed NFT. Settings identifies the accepted pool credential and validity asset, and registration pins the pair and pool marker. The feed starts with one authenticated observation.
2. **Observe.** Anyone can submit a transaction using the selected pool and Settings as reference inputs. The transaction preserves the feed NFT and commits the exact recalculated state. Its earliest validity time must be at least one observation gap after the previous observation's latest validity time.
3. **Record history.** Accumulate the previous confirmed price over elapsed time. The median of that price, the previous sample, and the new spot sample supplies the target. Clamp each update, store the new sample, and keep bounded checkpoints. A long observation gap starts a new history and warm-up period.
4. **Read.** The market pins the exact feed NFT. Entry and exit require positive ADA-quoted TWAP data, sufficient history and observations, and freshness through the end of the transaction's validity range. Return the effective duration of the chosen checkpoint. An older checkpoint may give a longer average up to twice the requested window.

An observation reads one pool state. It establishes a price history for that pool, with freshness subject to keeper availability and chain confirmation. The dashboard displays pool spot and Dwelt's mark separately. The position price changes when a new Dwelt reading becomes available. The settlement transaction always recomputes its own mark against the read rules.

ContractsLibrary Settings governs observation limits and can pause feed registration and updates. Client trading controls also display the pause. The perp validator's freshness rule ages out existing reads when the keeper stops updating.

## Components

| Component | Responsibility |
|---|---|
| on-chain | Aiken feed, pool fixture, and perp validators with unit tests |
| blueprint | Generated CIP-57 script and parameter definitions |
| off-chain | Mesh transaction builders, deployment and keeper commands, and devnet lifecycle tests |
| off-chain/client | The /demo app with Trade, LP, and Oracle views and CIP-30 wallet signing |
| devnet | Yaci lifecycle and indexer endpoints written to the shared .env |

The chart uses checkpoint history for historical candles and the current pool spot as a separate quote. The browser requests chain data through the demo server, which keeps provider credentials on the server. Wallets sign locally. The chain stores market state.

## Testnet proof

Prefund separate LP and trader test wallets. Register and warm a feed, add an ADA offer from the LP, and use the trader wallet to open one position. Confirm another eligible observation, inspect the new mark and unrealized P&L, and close. Check both payout amounts on chain. In the integration suite, check stale entry and settlement, margin top-ups, direction, bounded profit and loss, and value conservation.

The Preprod manifest records the feed and market identity and price settings. Use a verified Minswap V2 pool when available. Label the fixture source when its owner supplies test reserves. [Minswap V2 specification](https://github.com/minswap/minswap-dex-v2/blob/main/amm-v2-docs/amm-v2-specs.md)

### Preprod ADA price sources

On December 11, 2026 (Lagos), the authenticated Minswap V2 pool held 382,972.082840 test ADA and 238,520.250717 tUSDM in its datum reserves. The test token's matching CIP-68 metadata declares six decimals. Dwelt's fixed-point source calculation returned 0.622813675994 tUSDM per test ADA. The two latest updates were 25 minutes apart on December 10, following an interval of more than 28 days. Keepers can observe the same reserves throughout an idle period. The last pool-output time and the keeper's last observation time measure different events. [Pool output](https://preprod.cardanoscan.io/transaction/499ba8ec9d7fe2429b49ac678e03bba278d17f559128d1982b6850ac8a8b3365) · [Previous update](https://preprod.cardanoscan.io/transaction/7ce8192ac25cc1c8e273ca35a4a0d8ed8733cdd868773ce1c305a9ff2e77a0b9) · [November output](https://preprod.cardanoscan.io/transaction/8bab6b571abb60ec5b213da01ce4bde1d7ca4f550f46ae554711792518edbf8d) · [Token metadata](https://preprod.cardanoscan.io/transaction/40d35fc3edea7a66c5e54770da1ef3b843d13b4939f7ac3a3d1270ca503a636a)

The documented Charli3 push feed still held its ADA/USD NFT. Its last price was 0.407740 USD per ADA, published December 14, 2025 at 10:17:39.510 UTC and expired 30 minutes later. Later activity at the same address included node updates. The aggregate price has its own timestamp and expiry. Charli3 reports that it ceased operations in May 2026. [Feed registry](https://docs.charli3.io/oracles/resources/networks/preprod#adausd) · [Aggregate output](https://preprod.cardanoscan.io/transaction/6f518a1d46d9bcb00ca0a62cf467e111fe27a66deaf294db4472b0fe46014f52) · [Operator notice](https://charli3.io/)

The tUSDM pool establishes a test-token exchange rate. A dollar-denominated settlement market requires a fresh, verifiable USD input. Pyth Pro offers an external signed ADA/USD feed (ID 16) with a Preprod verifier. The consumer must check the signed timestamp. Reading its state NFT alone supplies no quote. Using Pyth would introduce a publisher dependency into Dwelt's pool-derived design. [Pyth Cardano integration](https://docs.pyth.network/pro/use-prices-on-blockchain/cardano) · [Verifier deployments](https://docs.pyth.network/pro/contract-addresses#cardano)

## Product hypothesis

Dwelt gives a consuming contract price history computed from its selected Cardano pool. The perp market demonstrates direct use of that price. A protocol or token sponsor could fund feed updates and monitoring for a specific pair. Measure the actual transaction fee and update cadence before quoting an operating cost or claiming an integration.

The [Cardano DevX Hackathon rules](https://alwaystrue.io/terms-hackathon) require an independently runnable Preprod frontend, deployed validators, and devnet end-to-end tests. The submission should identify the deployed scripts and distinguish the test fixture from an observed DEX pool.
