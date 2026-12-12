# Dwelt protocol

Dwelt turns Cardano pool reserves into a price that another contract can verify in its own transaction. The feed stores samples and confirmed prices. The reader computes the average when a contract requests it.

| Value | Meaning |
| --- | --- |
| Pool sample | The ratio of the two reserves at an observation. |
| Confirmed price | The price after applying the median filter and, after warm-up, the movement limit. |
| Time-weighted average price (TWAP) | The average confirmed price over the interval returned by the reader. |

[Preprod deployments](../README.md#preprod-contracts) · [Reading a feed](#reading-a-feed) · [Lending](#lending) · [History](#history) · [Operating a feed](#operating-a-feed)

## Native feed

### Identity

Each [deployment manifest](../deployments) identifies a network, pool, asset pair, Settings instance and registration input. The [native validator](../on-chain/validators/feed.ak) uses the pool source and Settings asset as parameters. Its script hash is also the feed's minting policy.

Registration consumes a unique input and mints one feed NFT. The token name is the 28-byte BLAKE2b hash of the CBOR-encoded input reference. Two registrations can share a policy. Consumers pin the network, script address, policy ID **and token name**.

The state output holds the NFT, positive ADA and an inline [feed datum](../on-chain/lib/schema.ak), with no reference script. An observation spends one state at the feed address, preserves its NFT and at least its ADA, and creates the exact successor datum. It cannot mint or burn under the feed policy. Anyone can submit this transaction and pay its fee.

### Pool authentication

Registration and each observation reference the pool and Settings on the same ledger. The [pool reader](../on-chain/lib/source.ak) checks the payment script, one pool authentication token, the configured liquidity token and both asset identities. It decodes [Minswap V2's pool datum](https://github.com/minswap/minswap-dex-v2/blob/main/lib/amm_dex_v2/types.ak) and checks that the output covers both positive reserves. Using the declared reserves avoids counting deposits and accumulated fees as tradable liquidity.

The manifests use [Minswap V2 identifiers](https://github.com/minswap/sdk). The reader orders reserves by the configured base and quote assets, regardless of their order in the datum.

```text
scale  = 10^12
sample = floor(quote reserve × scale / base reserve)
depth  = quote reserve
```

All reserves use atomic units. A zero sample or insufficient quote depth rejects the update.

### Observation rules

Both Preprod feeds use these [Settings](../off-chain/src/settings.ts). An authorized key can propose a change, including a pause. Applying it requires the configured one-hour delay.

| Parameter | Preprod value |
| --- | --- |
| Minimum quote reserve | 50,000 test ADA |
| Maximum transaction interval | 2 minutes |
| Minimum gap after the previous interval ends | 2 minutes |
| Warm-up | 5 accepted observations after initialization |
| Maximum confirmed movement after warm-up | 50 basis points per minute |
| Minimum checkpoint spacing | 5 minutes |
| Retained checkpoints | Up to 36 |

The validator requires finite bounds and records the lower bound as the observation time. The upper bound limits how soon the next update can start. A two-minute minimum gap therefore does not imply an update every two minutes.

1. **Initialize.** Registration sets the pending and confirmed prices to the authenticated sample, with zero confirmations and zero cumulative price.
2. **Accumulate.** For elapsed time `dt` in milliseconds, add `previous confirmed price × dt` to the cumulative price. Each price applies until the next observation.
3. **Filter.** Take the median of the previous confirmed price, the previous pending sample and the new sample. Store the new sample as pending. During warm-up the median becomes the confirmed price directly.
4. **Limit movement.** After warm-up, clamp that median to the previous confirmed price plus or minus `floor(previous price × basis points per minute × dt / 600,000,000)`. The confirmed price stays positive.
5. **Checkpoint.** Warm-up requires at least two observations, even if Settings specify fewer. The final warm-up observation starts the usable history. Later observations save the time and cumulative price once the checkpoint spacing has elapsed. The confirmation count stops at 36.

[History recovery](../on-chain/lib/history.ak) takes precedence over these updates. If elapsed time exceeds `4 × max(minimum gap + maximum interval, checkpoint spacing)`, the validator reinitializes from the new sample. That threshold is 20 minutes on Preprod. The feed must warm up again and accumulate a complete averaging window. Shorter gaps carry forward the previous confirmed price.

For example, with a confirmed price of 100 and a pending sample of 100, one sample at 150 leaves the confirmed price at 100. A second sample at 150 moves the median to 150. With four minutes elapsed and the default movement limit, the confirmed price can rise only to 102.

## Reading a feed

### Contract integration

Pass the feed state as a reference input. The [Aiken reader](../on-chain/lib/reader.ak) expects exactly one matching state at the script address. The consumer supplies its own asset identities, window, maximum age and minimum confirmation count.

```aiken
use reader.{read}

let reading = read(tx, feed_policy, feed_name, 1_800_000, 360_000, 5)
expect reading.base == collateral && reading.quote == ada
expect reading.depth >= minimum_depth
```

The [lending validator](../on-chain/validators/lending.ak) pins the pair and timing parameters. A consumer can add its own minimum depth as shown above. For a transaction with bounds `lower` and `upper`, the last observation must be at or before `lower` and still fresh at `upper`.

The reader selects the newest checkpoint at or before `lower − window`. It rejects missing history, insufficient confirmations, nonpositive prices and durations longer than twice the requested window.

```text
duration = lower − checkpoint time
current  = cumulative + confirmed price × (lower − last observation)
TWAP     = floor((current − checkpoint cumulative) / duration)
```

For a requested 30 minutes the effective interval can be 30 to 60 minutes. Use `effective_window_ms` when an integration needs a narrower range. The reader also returns the assets, observation time, confirmation count, depth and confirmed price.

### Units and status

The [CLI](../README.md#read-a-feed-from-the-terminal) and the web server return large integers as decimal strings. Keep integer precision for contract calculations. Apply the token decimals only for display.

```text
ADA per token = TWAP × 10^baseDecimals / (10^12 × 10^6)
```

tMIN uses whole units. The interface can group 100 million tMIN for display. tUSDM uses six decimals and trades against test ADA. Its price makes no assumption about a dollar peg.

The client uses a price only when the reading is `live`. Other states include `warming`, `thin`, `paused` and `stale`. A Settings pause prevents new observations. An on-chain consumer reading only the feed can still accept an existing observation until its own age limit expires.

### Risk and liquidity

A fresh observation can repeat unchanged reserves. The median filters isolated moves against a stable history, while persistent moves can affect the TWAP. A slow average can lag a real crash. Keepers must continue submitting observations for price-dependent actions to remain available.

`anchor_ok` compares an independently authenticated price with the TWAP within an inclusive basis-point tolerance. `cost_to_move` estimates one round of constant-product arbitrage loss in quote units. It excludes fees and assumes arbitrage restores the original price. Neither pool depth nor this estimate guarantees the proceeds of selling collateral.

[Liqwid’s CGOLD proposal](https://gov.liqwid.finance/t/list-cgold-on-liqwid/2023) illustrates the distinction. It proposed gold benchmarks for valuation and a separate borrowing cap of 20% of available DEX liquidity. Dwelt reports one pool’s quote reserve. The demo limits borrowing by collateral value and available ADA, without applying a market-wide liquidity cap.

## Lending

The Preprod demo has separate [tMIN](../deployments/preprod-lending.json) and [tUSDM](../deployments/preprod-tusdm-lending.json) markets. Each [market](../off-chain/src/lending.ts) pins a one-time bootstrap input, a native feed NFT, a collateral asset, timing limits and an optional reporter key. Its validator doubles as its minting policy.

### Pool and positions

| State | Recorded data | Locked assets |
| --- | --- | --- |
| Pool | Cash, debt, total shares, next ID | One `POOL` NFT, cash and 3 ADA |
| Receipt | ID, lender payment key hash, shares | One receipt NFT and 2 ADA |
| Loan | ID, borrower payment key hash, collateral, debt | One loan NFT, collateral and 2 ADA |

Bootstrap consumes the seed and initializes all counters at zero. Receipts and loans share a market-local sequence. Their token names start with `R` or `L` followed by an eight-byte big-endian ID. A receipt belongs to the original lender.

Each action spends the current pool and, where applicable, the affected receipt or loan. The validator checks the exact asset bundles, inline data, mint or burn, recipient payments and successor states. Competing submissions may need to rebuild against a newer pool output. Output deposits are separate from pool value. Closing a position returns its 2 ADA deposit to its owner.

### Supply and withdrawal

Pool value is cash plus outstanding principal. Let `V` be that value and `S` the outstanding shares before an action. ADA amounts in the calculations below are in lovelace.

- The first deposit issues one share per lovelace. Later deposits issue `floor(deposit × S / V)` shares. Each deposit must mint a positive number of shares in a new receipt.
- A lender redeems shares from one receipt for `floor(shares × V / S)`, limited by available cash. Partial redemption must pay a positive amount. Final redemption requires all debt to be settled.
- At zero value with shares outstanding, deposits stop. Anyone can close an impaired receipt in full and return its deposit to the lender. Deposits resume once all shares have cleared.

Origination fees accrue to the pool. There is no periodic interest. Unrecovered debt reduces the value of every share.

### Borrowing and repayment

Let `C` be collateral in atomic units, `P` the scaled TWAP, `D` the gross principal and `scale = 10^12`. The [quote functions](../off-chain/src/lending-quotes.ts) mirror the validator’s integer arithmetic.

```text
maximum principal = min(cash, floor(C × P × 6,000 / (scale × 10,000)))
origination fee   = ceil(D × 50 / 10,000)
borrower proceeds = D − origination fee
```

The borrower signs to open the loan. Proceeds must be positive. Cash falls by the proceeds and debt rises by the gross principal. For example, collateral worth 100 ADA supports at most 60 ADA of debt when the pool has enough cash. Drawing 40 ADA pays out 39.8 ADA before network fees and the separate loan deposit.

| Action | Requires a fresh TWAP | Rule |
| --- | --- | --- |
| Borrow or remove collateral | Yes | Debt must stay at or below 60% of collateral value. |
| Liquidate | Yes | Debt must reach at least 75% of collateral value. |
| Repay or add collateral | No | The borrower signs. Full repayment releases all collateral. |
| Supply or redeem shares | No | Share accounting and cash limits still apply. |

### Liquidation

The validator compares `D × 10,000 × scale` with `C × P × 7,500` before rounding. The health factor is `0.75 × collateral value / debt`. Liquidation becomes possible at or below one.

A liquidator signs and repays the pool in exchange for collateral with a 5% bonus.

- If `ceil(D × 10,500 × scale / (P × 10,000))` fits within the collateral, the liquidator pays all principal and takes that many units. The borrower receives the surplus.
- Otherwise the liquidator takes all collateral and pays `floor(C × P × 10,000 / (10,500 × scale))`. Recovery can round to zero. The loan closes and the pool writes off the shortfall.

Both public markets use the native price. A market configured with an Ed25519 reporter key may also accept a signed quote for liquidation. The report must cover the transaction interval, expire within 120 seconds of observation and fall within 500 basis points of the TWAP.

When a quote is present, both prices must permit liquidation. The TWAP determines the payout. The [signature payload](../on-chain/validators/lending.ak) binds `dwelt/lending/v1`, the market policy ID, price, observation time and expiry.

## History

The feed datum holds a bounded list of cumulative checkpoints. The [archive](../off-chain/src/native-history.ts) follows the feed NFT from its registration seed through successive spends, verifying the network, identity, datum, assets, block and validity interval. It waits 12 additional blocks before archiving an observation. A changed chain checkpoint stops advancement and preserves the saved history.

The [chart](../off-chain/src/native-chart.ts) keeps up to 1,440 verified observations. It shows pool samples, confirmed prices and averages evaluated at confirmation. It preserves gaps during warm-up, expiry and recovery. Backfill can recover published observations after an outage. It cannot recover trades between observations or create missing prices.

### Read API

[Start the frontend](../README.md#run-locally) to run the application server. The first three endpoints default to tMIN. Append `?pair=tusdm-ada` for tUSDM.

| GET route | Response |
| --- | --- |
| `/api/feeds` | Network, manifest, feed identity and current reading |
| `/api/demo/native-history` | Verified price series, synchronization status and gaps |
| `/api/demo/lending-config` | Lending deployment and native feed identity |
| `/api/feeds/mainnet` | Read-only pool catalogue with price, depth and status |
| `/api/feeds/mainnet/night-ada` | One pool and its linked reserve history |

The [mainnet pool views](../off-chain/src/pool-service.ts) compute prices from pool outputs off-chain. Their 30-minute average requires linked history and at least two reserve changes. They carry no Dwelt feed NFT and cannot authorize Preprod loans.

## Signed reports

The [signed report catalogue](../off-chain/scripts/preprod-feed.mjs) uses a separate trust model. Publishers attest to external observations. The Preprod validators check the publisher and report transition. They cannot independently inspect exchange trades or mainnet UTxOs.

| Pair | Evidence | Expiry |
| --- | --- | --- |
| ADA/USD, BTC/USD, ETH/USD | Fiat trades from Coinbase, Bitstamp and Kraken | 120 seconds after the oldest included trade |
| NIGHT/ADA | Minswap V2 reserve changes | 10 minutes after the last eligible change |
| USDCx/USD | SundaeSwap V3 reserves and Dwelt’s ADA/USD report | Earlier of ADA/USD expiry and 15 minutes after the last eligible change |

The exchange publisher requires at least two fresh venues within 50 basis points. It uses the midpoint of two prices or the median of three, in microdollars. The report retains venue, trade ID, timestamp and price.

The pool publishers use a 15-minute average ending at the latest eligible reserve change. Their validators recompute the average from signed evidence. The USDCx calculation excludes protocol fees from ADA reserves and divides USD per ADA by USDCx per ADA. Pool reports use 12 decimals per whole base token. Polling an unchanged pool cannot extend expiry.

After `just build`, read a signed report from the repository root with `node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-feed.mjs ADA/USD`. Verify the report identity and expiry before using its value.

## Operating a feed

Reading a public feed needs only its manifest and a provider. Publishing costs test ADA. Run a keeper with a dedicated funded Preprod wallet and a private, persistent working directory. Set `CARDANO_NETWORK=preprod`, `MNEMONIC` and a Preprod provider key in the keeper environment. Keep signing credentials out of the frontend.

After [building Dwelt](../README.md#run-locally), set `DWELT` to the absolute repository path. Copy the chosen public manifest into the working directory as `native-feed.json` to follow an existing feed.

```sh
node "$DWELT/off-chain/dist/cli.js" feed-read native-feed.json
node "$DWELT/off-chain/dist/cli.js" feed-keeper native-feed.json
```

- **Registration.** For a new feed, use `feed-register <source.json> native-feed.json` in a new directory. The [example source](../off-chain/preprod-source.json) identifies the tMIN pool. Registration creates Settings when none are supplied and consumes a new seed, producing a different feed identity.
- **Recovery.** Preserve the manifest and pending transaction files together. The keeper checks the chain before resubmitting a pending update and stops at expiry. An unavailable provider can trigger a Koios retry. A stale or invalid price cannot trigger a provider switch.
- **Settings.** The owner proposes a pause or restart with `feed-pause` or `feed-unpause`, then runs `feed-apply-settings` after the delay. Each command takes the manifest path.
- **Fees.** Between confirmed updates, `feed-reference native-feed.json` publishes a reusable validator script. The keeper checks it against the feed identity before use. The script output never holds the feed NFT.

| tUSDM observation | Bytes | Fee in test ADA |
| --- | ---: | ---: |
| [Attached script](https://preprod.cardanoscan.io/transaction/cce24b137d27fb5d5e9d917393b298a27e10506871163ff8c241d3b1ad677222) | 5,513 | 0.450929 |
| [Publish reference script](https://preprod.cardanoscan.io/transaction/1fd477f55ea61df295899e1831ed28d12e66e023b5a30d1bd252a080ca8a6978) | 5,064 | 0.378373 |
| [Referenced script](https://preprod.cardanoscan.io/transaction/fca5fc20832d4b44193b39d7ee5061a6160f3fbfbca67d5dbbb04be22d81a94c) | 776 | 0.317061 |

These are individual Preprod transactions during warm-up. Transaction size and fees change as the checkpoint history grows.

### Monitoring and backfill

Run the following processes separately with read-only credentials. Use a separate archive directory per feed.

```sh
node "$DWELT/off-chain/scripts/monitor-feed.mjs" native-feed.json
node "$DWELT/off-chain/scripts/backfill-feed.mjs" --manifest native-feed.json --state ./archive
```

The archive worker supports `--once`, `--status` and `--export`. The [Compose configuration](../off-chain/compose.yaml) defines separate profiles for the tMIN and tUSDM keepers, monitors, archives and liquidation services.
