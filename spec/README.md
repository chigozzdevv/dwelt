# Protocol specifications

[Dwelt's build spec](../dwelt.md) defines the permissionless pool oracle. It is the protocol acceptance specification. The consumer at `/demo` is a shared-liquidity lending market. Its state, rounding, liquidation and lender-share rules are defined in [the lending specification](lending.md).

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
| Consumer demonstration | Shared ADA liquidity and collateral loans in `lending.ak`, `lending.ts` and `/demo` |
| History archive | `off-chain/src/native-history.ts`, `off-chain/scripts/backfill-feed.mjs` |

The native reader returns TWAP, confirmed price, quote reserve depth, last observation time, confirmation count, effective averaging window and exact assets. `anchor_ok` checks a positive reported price against the TWAP within a nonnegative basis-point limit. `cost_to_move` estimates the spec's constant-product arbitrage loss in quote atomic units. It excludes fees and depends on arbitrage restoring the pool price after each push.

Native observations apply the median during warm-up, then apply the specified movement limit using elapsed time. Warm-up requires at least two observations even when Settings request fewer. The final warm-up confirmation seeds the first consumable checkpoint, so a complete averaging window must accumulate after warm-up. Initial and recovery samples cannot contaminate a usable TWAP.

Four further safeguards refine the original build plan. Each observation starts after the previous transaction's upper validity bound plus the minimum gap. Freshness must cover the consumer's entire transaction interval. An averaging checkpoint may overshoot the requested window by at most that window. An excessive observation gap resets the history and starts warm-up again. These rules prevent overlapping samples, an expired transaction using a previously fresh price, misleading averaging durations and unlimited movement after downtime. Below the reset threshold, the accumulator carries the last confirmed price over time between observations.

Settings govern observations and can pause their publication. Consumer read limits remain pinned by each integration. An unchanged pool can be observed again. Observation freshness measures when the pool was sampled, and does not establish when its market price last changed.

A keeper may attach the native validator directly or publish it once in a separate payment-key output and reference it in subsequent observations. Both paths spend the same feed NFT, reference the authenticated pool and Settings, and produce the same next datum. The script output carries no feed NFT. The native feed output itself must remain free of reference scripts.

`feed-reference` requires the registered feed and a dedicated keeper wallet. The CLI stages the signed publication before submission, checks the keeper address and script identity, and binds its receipt to the full feed unit. A pending publication blocks new observations from this wallet and vice versa. Registration, observation and Settings transactions exclude reference scripts from automatic input selection. A missing or mismatched configured script stops the keeper from signing that update. Other wallets can still submit observations with the validator attached directly.

On Preprod the keeper waits until the chain tip reaches the previous upper bound plus the minimum gap. It targets a 90-second validity interval plus observed tip lag rounded up to whole seconds, capped by Settings. This brings the next eligible update forward when the tip is recent. It rejects a tip over two seconds ahead of the local clock and checks the remaining time before signing (45 seconds or half the interval, whichever is smaller). The chain tip still supplies the observation time.

The default Preprod provider is Demeter when its key is configured. Demeter serves the Blockfrost API. The keeper, freshness monitor, demo and chart history start each read on the primary provider. A transport or availability error permits one attempt through Koios. The keeper can also repeat preparation through Koios when a tip leaves insufficient time. It retries the primary on the next cycle and gives a failed backup a 60-second cooldown. Validation errors and paused feeds do not trigger a provider switch. The keeper journals and submits one signed observation before sleeping. It checks the current output before retrying a pending submission and stops submitting at expiry by either chain or local time. After confirmation or replacement, it ignores indexer results at or before the consumed observation for 30 seconds. The on-chain timing rules and the six-minute consumer freshness limit remain unchanged.

The native feed and signed publisher validators retain their existing interfaces. Lending has its own one-shot pool identity and deployment manifest. Build `blueprint/plutus.json` with `just build-on-chain`. Consumers use that blueprint and the standard `.env` connection keys.

## Lending consumer

Lenders supply ADA to one authenticated pool and receive individual share receipts. Their deposits jointly fund borrowing. Borrowers lock the native collateral token pinned by the pool and receive ADA, subject to a fresh Dwelt TWAP and the loan-to-value limit. A fixed upfront fee stays in the pool. Share value includes outstanding principal and realised fees.

Repayment and collateral top-ups require no price. New borrowing, collateral withdrawal and liquidation require a usable feed across the entire transaction. A stale or recovering feed blocks those price-dependent actions. Partial and full lender withdrawals redeem shares against available cash. Loans resolving below their debt write the loss into pool equity.

The optional reporter path verifies a domain-separated Ed25519 price report and checks it against Dwelt's anchor. Both the native price and the anchored report must support liquidation. Native TWAP determines the collateral payout. The public pool uses the native price directly. The intentionally unsafe spot-price comparison belongs to controlled tests and cannot access the shared pool.

## Signed publisher feeds

These independently operated feeds have a publisher trust model. Their exchange and cross-network source evidence is collected off-chain and attested on Preprod. Their reports and archives do not count as permissionless native pool-oracle history.

### ADA/USD publisher

Dwelt reads executed fiat ADA/USD trades from Coinbase, Bitstamp and Kraken. At least two venues must provide observations no more than 120 seconds old. All eligible prices must agree within 50 basis points. The publisher uses the midpoint of two prices, rounded to microdollars, or the median of three. It can use the two newest eligible trades after that agreement check when an earlier trade would keep the report from advancing or leave less than 75 seconds for a new confirmation. The oldest included trade sets the 120-second expiry. If neither selection leaves 75 seconds, the operator can still publish an advancing report with at least 30 seconds left. Every included venue's trade ID, timestamp and microdollar price is retained in the inline report. The publisher signs the source observations. Aiken verifies the publisher signature and the report transition, while exchange evidence is collected and checked off-chain.


## Additional Preprod feeds

**BTC/USD and ETH/USD** use fiat trades from Coinbase, Bitstamp and Kraken and the direct spot validator. Each requires at least two fresh venues and applies the same 50 basis point agreement and 120-second expiry rules as ADA/USD. Each has a separate owner, one-shot seed, script address and singleton. Venue evidence includes the exact market pair, which the publisher and read-only client verify. The price is in microdollars per BTC or ETH.

**NIGHT/ADA and USDCx/USD** use dedicated `MP` singletons. Both use a 15-minute reserve-ratio TWAP ending at the latest eligible mainnet reserve change. The reader verifies the pool identity, predecessor links, asset pair, depth and at least two reserve changes at distinct timestamps. The signed evidence preserves the ordered pool output references, reserves and times. The validator recomputes the TWAP and requires each update to advance at least one source without moving either source backwards. Price integers use 12 decimals in whole-quote units per whole-base unit. Mainnet pool contents are authenticated off-chain and attested by the publisher because the report lives on Preprod.

- **NIGHT/ADA** uses the pinned Minswap V2 pool and publishes ADA per NIGHT. The last eligible reserve change expires after 10 minutes.
- **USDCx/USD** uses the pinned SundaeSwap V3 pool. Dwelt subtracts protocol fees from its ADA reserves and divides the authenticated ADA/USD reference by the USDCx-per-ADA TWAP. The validator checks the exact Dwelt ADA/USD singleton in a Preprod reference input and checks the arithmetic. The price expires at the earlier of the ADA/USD report expiry and 15 minutes after the last eligible pool change.

Both pool publishers wait for recent, sufficiently active reserves. Polling an idle pool cannot refresh it. New feeds start with `missing` status until the first valid publication is confirmed. A stale report keeps its original timestamps. Consumers choose the exact feed identity and check the price expiry before using it.

### Dwelt USD publisher

The publisher can run independently of a pool or market deployment. It pins the exact Cardano mainnet USDCx policy and token name and publishes its redemption-based USD reference. USDCx is backed 1:1 by USDC through Circle xReserve. The dollar leg depends on that redemption relationship and on the Dwelt publisher's signed report. The Cardano validator checks the signature and publication rules. Exchange executions are observed off-chain. [Circle xReserve and USDCx](https://www.circle.com/blog/usdcx-on-cardano-now-available-via-circle-xreserve)

The publisher reads USDC/USD trades from Gemini, Bitstamp and Kraken. At least two venues must have trades no more than 15 minutes old. All included prices must be within 50 basis points of one another. The rounded midpoint of two prices or the median of three is published in microdollars. The oldest included trade sets the report timestamp and its 15-minute expiry. The inline datum records each trade ID, original timestamp and price. Repeated polling cannot renew an observation. [Gemini trades API](https://developer.gemini.com/trading/rest-api/market-data) · [Bitstamp API](https://www.bitstamp.net/api/) · [Kraken trades API](https://docs.kraken.com/api-reference/market-data/get-recent-trades)

Initialization consumes the owner's seed and creates one `FX` token in a script output. The script address commits to the owner, seed, stablecoin and maximum age. An update must preserve the token and its deposited ADA, use a strictly newer observation, and fit fully within the report validity interval. A consumer reads that output using the existing FX datum format and pins its address and token. A Preprod or local publication exercises the write path for the mainnet asset reference. A pool-derived consumer needs the exact matching quote asset on its own ledger.

## Components

| Component | Responsibility |
|---|---|
| `on-chain/` | Native oracle, lending and signed publisher validators |
| `blueprint/` | Generated CIP-57 scripts and parameter definitions |
| `off-chain/src/` | Feed, lending and publisher builders, commands and tests |
| `off-chain/client/` | Markets, borrowing, lender liquidity, positions and wallet signing at `/demo` |
| `devnet/` | Isolated Yaci lifecycle and standard `.env` connection values |

The browser reads chain data through the application server, which keeps provider credentials server-side. Wallets sign locally. Feed history, pool cash, lender receipts and loans are on-chain state. The chart uses confirmed native observations and preserves gaps without inventing trades or candles.
