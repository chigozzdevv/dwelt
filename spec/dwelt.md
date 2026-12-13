# Dwelt protocol

Dwelt is an on-chain oracle for Cardano native assets. It verifies DEX pool reserves and publishes a price that another contract can read in its own transaction. The feed stores samples and confirmed prices. The reader computes the average when a contract requests it.

| Value | Meaning |
| --- | --- |
| Pool sample | The ratio of the two reserves at an observation. |
| Confirmed price | The price after applying the median filter and, after warm-up, the movement limit. |
| Time-weighted average price (TWAP) | The average confirmed price over the interval returned by the reader. |

[Preprod deployments](../README.md#preprod-contracts) · [Reading a feed](#reading-a-feed) · [Lending](#lending) · [History](#history) · [Operating a feed](#operating-a-feed)

## Native feed

### Identity

Each [deployment manifest](../deployments) identifies a network, asset pair, pool configuration, Settings instance and registration input. The [native validator](../on-chain/validators/feed.ak) uses the pool source and Settings asset as parameters. Its script hash is also the feed's minting policy.

Registration consumes a unique input and mints one feed NFT. The token name is the 28-byte BLAKE2b hash of the CBOR-encoded input reference. Two registrations can share a policy. Consumers pin the network, script address, policy ID **and token name**.

The state output holds the NFT, positive ADA and an inline [feed datum](../on-chain/lib/schema.ak), with no reference script. An observation spends one state at the feed address, preserves its NFT and at least its ADA, and creates the exact successor datum. It cannot mint or burn under the feed policy. Anyone can submit this transaction and pay its fee.

### Preprod pool authentication

Registration and each observation reference the pool and Settings on the same ledger. The [pool reader](../on-chain/lib/source.ak) checks the payment script, one pool authentication token, the configured liquidity token and both asset identities. It decodes [Minswap V2's pool datum](https://github.com/minswap/minswap-dex-v2/blob/main/lib/amm_dex_v2/types.ak) and checks that the output covers both positive reserves. Using the declared reserves avoids counting deposits and accumulated fees as tradable liquidity.

The two lending feeds use [Minswap V2 identifiers](https://github.com/minswap/sdk). The reader orders reserves by the configured base and quote assets, regardless of their order in the datum.

```text
scale  = 10^12
sample = floor(quote reserve × scale / base reserve)
depth  = quote reserve
```

All reserves use atomic units. On these Preprod feeds, a zero sample or insufficient quote depth rejects the update.

### Observation rules

The lending feeds use these [Settings](../off-chain/src/settings.ts). An authorized key can propose a change, including a pause. Applying it requires the configured one-hour delay.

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

## Composite feeds

A [composite feed](../on-chain/validators/composite.ak) prices one native asset in ADA using one to three distinct pools on the same ledger. Its policy commits to the Settings identity, ordered pool rules, required votes, maximum spread and price lifetime. A pool cannot be added or replaced by a keeper.

The price output uses the native feed datum. A second NFT under the same policy appends the byte `01` to the feed token name. Its output records the Settings depth floor and each pool’s token reserve, lovelace reserve and activity time. Both outputs must come from the same transaction and move together, preserving their respective deposits. Off-chain readers locate the price and activity NFTs in one address snapshot and reject mismatched transaction IDs. Consumers reference only the price output and enforce a maximum age no greater than the feed’s configured lifetime.

### Sources

Every update supplies a distinct reference input for each configured pool. The [validator](../on-chain/lib/reserves.ak) checks the payment script, authentication policy, marker quantity, asset identities, inline datum and reserve coverage. The operator verifies the DEX deployment and pool identifiers before registration.

| Pool | Identity | Tradable reserves |
| --- | --- | --- |
| [Minswap V2](https://github.com/minswap/minswap-dex-v2/blob/main/lib/amm_dex_v2/types.ak) | `MSP` marker and pool LP token | ADA and token reserves declared in the datum |
| [SundaeSwap V3](https://github.com/SundaeSwap-finance/sundae-contracts/blob/main/lib/types/pool.ak) | Pool NFT with prefix `000de140` and the datum identifier | Token balance and ADA less protocol fees, once the market opens |
| [WingRiders Rapid](https://github.com/WingRiders/rapid-dex/blob/main/sdk/core/src/on-chain/transaction/create-pool.ts) | `P` marker and the share token named by the datum | Balances less treasury amounts and the 2 ADA pool deposit |

### Preprod sources

The [USDCx/ADA feed](../deployments/preprod-usdcx-v2.json) pins one Minswap V2 pool and one SundaeSwap V3 pool for the same six-decimal Preprod token. Both must qualify. Each pool requires 50,000 test ADA and a change of at least one basis point in both reserves within an hour. The maximum spread is 1%. The displayed spread compares the two raw reserve prices even when a pool fails the depth check. This diagnostic does not authorize a price.

The [tMIN](../deployments/preprod-tmin-v2.json) and [tUSDM](../deployments/preprod-tusdm-v2.json) composite feeds each monitor one Minswap V2 pool with the same depth and activity requirements. These three feeds have separate identities from the feeds used in lending.

### Activity and agreement

Registration records the reserves with no activity credit. Each source must hold at least the larger of its configured minimum and the Settings minimum. Falling below that floor clears activity. A qualifying change requires both reserves to move in opposite directions, each by at least `minChangeBps` of its previous balance. Both snapshots must satisfy the depth floor. The previous observation’s lower bound provides a conservative timestamp for the change. This measures net reserve movement. It cannot identify individual trades or rule out wash trading.

An observation counts the pool only when the price is positive and its activity remains valid through the later of the transaction’s upper bound and the price’s expiry. Repeated reads, new output references, deposits and withdrawals alone cannot renew activity.

The [agreement rule](../on-chain/lib/aggregation.ak) requires a strict majority of the configured pools, even when a pool becomes ineligible. A group agrees when `(highest − lowest) × 10,000 ≤ lowest × maxSpreadBps`.

| Eligible observations | Result |
| --- | --- |
| Three agree | Median price |
| Two agree and meet quorum | Integer midpoint, rounded down |
| One agrees with each of the other two, which disagree with each other | Suspend because the majority is ambiguous |
| Only one qualifies | Accept only for a feed configured with one source |
| Too few qualify or no group agrees | Suspend |
| A required reference is missing, duplicated, malformed or unauthenticated | Reject the transaction. The previous observation expires normally |

Only participating ADA reserves contribute to depth. Each pool has one vote regardless of size. The aggregate sample enters the same time filter, movement limit and TWAP calculation as a native price. A single-pool manipulation cost estimate does not apply to this aggregate.

Suspension clears the price, pending sample, depth, confirmations and cumulative price. The zero fields encode an unavailable reading. Readers cannot use them for valuation. The first agreeing sample after suspension or a gap beyond the price lifetime starts fresh history. A complete warm-up and averaging window are required before borrowing or liquidation. Repayment and adding collateral remain available.

## Reading a feed

### Contract integration

The [standalone Aiken package](../aiken.toml) depends only on `aiken-lang/stdlib` v4.0.0. To use a local checkout, copy [`lib/dwelt.ak`](../lib/dwelt.ak) into your app's `lib/` directory and run `aiken check`. Run `just test-reader` in Dwelt to test both lending feeds and a suspended USDCx registration against archived on-chain datums.

1. Choose the [feed identity](../README.md#preprod-contracts) in your validator. Keep the policy, token name and expected assets independent of user input.
2. In the transaction builder, resolve the current output holding the feed NFT at the pinned address. Include it as a reference input and set finite validity bounds. If the keeper spends that output before submission, resolve the new output and rebuild.
3. In the validator, call `dwelt.read`. The reader requires exactly one matching reference input, checks both assets and computes the TWAP. This example values atomic tUSDM units in lovelace.

```aiken
use cardano/transaction.{Transaction}
use dwelt

pub fn value_in_lovelace(tx: Transaction, units: Int, minimum_depth: Int) -> Int {
  expect units >= 0
  let reading = dwelt.read(tx, dwelt.preprod_tusdm)
  expect reading.depth >= minimum_depth
  units * reading.twap / dwelt.scale
}
```

Use `dwelt.preprod_tmin` for the tMIN market. The composite presets are `dwelt.preprod_tmin_v2`, `dwelt.preprod_tusdm_v2` and `dwelt.preprod_usdcx_v2`. All presets require five confirmations and a 30-minute window. For a transaction with bounds `lower` and `upper`, the last observation must be at or before `lower` and at most six minutes old at `upper`. The [lending builder](../off-chain/src/lending.ts) and [validator](../on-chain/validators/lending.ak) demonstrate the full transaction using the [protocol reader](../on-chain/lib/reader.ak).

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

The client uses a price only when the reading is `live`. Other states include `warming`, `thin`, `suspended`, `paused` and `stale`. A Settings pause prevents new observations. An on-chain consumer reading only the feed can still accept an existing observation until its own age limit expires.

### Risk and liquidity

Both lending feeds can repeat unchanged reserves. Composite feeds enforce a separate activity deadline. The median filters isolated moves against a stable history, while persistent moves can affect the TWAP. A slow average can lag a real crash. Keepers must continue submitting observations for price-dependent actions to remain available.

`anchor_ok` compares an independently authenticated price with the TWAP within an inclusive basis-point tolerance. `cost_to_move` estimates one round of constant-product arbitrage loss in quote units. It excludes fees and assumes arbitrage restores the original price. Neither pool depth nor this estimate guarantees the proceeds of selling collateral.

[Liqwid’s CGOLD proposal](https://gov.liqwid.finance/t/list-cgold-on-liqwid/2023) illustrates the distinction. It proposed gold benchmarks for valuation and a separate borrowing cap of 20% of available DEX liquidity. The demo reads the quote reserve of its configured Minswap pool. The demo limits borrowing by collateral value and available ADA, without applying a market-wide liquidity cap.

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

The Preprod app starts the validity interval at the latest block’s slot. It allows up to 90 seconds from preparation for signing and submission. Actions that require a price must also end by the feed’s expiry.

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

The borrower signs to open the loan. Loans have no fixed due date. Borrowers can repay at any time while the position remains open. Proceeds must be positive. Cash falls by the proceeds and debt rises by the gross principal. For example, collateral worth 100 ADA supports at most 60 ADA of debt when the pool has enough cash. Drawing 40 ADA pays out 39.8 ADA before network fees and the separate loan deposit.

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

The [chart](../off-chain/src/native-chart.ts) keeps up to 1,440 verified observations. It shows pool samples, confirmed prices and averages evaluated at confirmation. It preserves gaps during warm-up, suspension, expiry and recovery. For a direct pool reading, `reservesChanged` compares each archived reserve ratio and ADA depth with the preceding observation. The first observation has no comparison. A price adjustment by the time filter alone leaves this flag false. Backfill can recover published observations after an outage. It cannot recover trades between observations or create missing prices.

## Developer API

The [TypeScript SDK](../off-chain/src/sdk/index.ts) uses the [hosted Preprod API](https://dwelt.trydepth.xyz/v1/feeds) by default. Applications can run the same service with their own Preprod provider. Both read the same [public deployments](../deployments). Contracts verify the referenced on-chain state independently of the HTTP server.

### Start a server

After [local setup](../README.md#run-locally), run `just -f off-chain/Justfile api` or use the compiled entry point from `off-chain/` with `node dist/api.js`. The default bind address is `127.0.0.1:8790`. Use `HOST` and `PORT` to change it. Keep provider keys on the server and leave `MNEMONIC` blank.

For Docker, run the following from the repository root after `just build`. This starts only the API and persists history in a Docker volume.

```sh
docker compose --env-file .env -f off-chain/compose.yaml up --build -d --no-deps api
```

For a shared host, put the service behind HTTPS, disable proxy buffering for streams, and set the proxy read timeout above 30 seconds. For a local server use `new Dwelt({ network: "preprod", baseUrl: "http://127.0.0.1:8790" })`.

### Endpoints

The SDK defaults to `v1` for the tMIN and tUSDM lending feeds. Choose `version: "v2"` for composite feeds. Both versions support the same current, history and stream routes. The SDK accepts slash-separated names.

| GET route | Response |
| --- | --- |
| `/v1/feeds` | Network, pair, asset units, token decimals, policy, token name, address and timing rules |
| `/v2/feeds` | Composite registry for tMIN/ADA, tUSDM/ADA and USDCx/ADA |
| `/v2/feeds/USDCx-ADA` | Current reading with pool depths, activity and source decisions |
| `/v1/feeds/tUSDM-ADA` | Current reading, observation and expiry times, effective window and output reference |
| `/v1/feeds/tUSDM-ADA/stream` | Server-sent events with the same JSON shape as the current reading |
| `/v1/feeds/tUSDM-ADA/history?limit=100` | Up to 1,440 verified points, oldest first, including gaps and resets |
| `/health` | HTTP 200 when all registered feeds are readable, 503 during startup or a read failure. Inspect each reading for freshness. |

```sh
curl -N https://dwelt.trydepth.xyz/v1/feeds/tUSDM-ADA/stream
```

**Prices.** `price` is the decimal TWAP in ADA per whole token. `twap` is the [scaled integer](#units-and-status) as a string. Both are null unless the current reading is live. Times are Unix milliseconds. `asOfMs` is the chain tip used for the average, `observedAtMs` is the last sample and `expiresAtMs` is the local cutoff. Discard cached values at expiry. Use `checkExpiry(reading)` before displaying a saved snapshot.

**Pool activity.** Composite readings include `sources` in configuration order. Each source reports its protocol, selection status, depth in lovelace and `changedAfterMs`. A null time means no qualifying activity is recorded. A source may be eligible while the feed lacks quorum.

**Subscriptions.** Each feed shares one refresh loop. The server waits 15 seconds between reads, shortening that delay to three seconds within a minute of expiry or when checking for recovery in the first minute after expiry. Clients receive the latest snapshot on connection, then updates when the output, TWAP or status changes. A new output can carry an unchanged price. Heartbeats arrive every 12 seconds. On provider failure the server closes affected streams and returns HTTP 503 for new reads. The SDK calls `onError`, retries with backoff and expires the last live reading locally even while disconnected. Call the returned function or pass an `AbortSignal` as `options.signal` to stop. Reconnection returns the latest snapshot without replaying missed events.

**History.** `getHistory(pair, limit)` returns a separate archive status and `points`. Each point records the TWAP at confirmation, which can be null during warm-up or recovery. Preserve `continuityReset` and `freshnessGapBefore`. Backfill starts automatically, so a new server can report `loading` with partial history. To follow existing backfill workers in read-only mode, set `DWELT_ARCHIVES` to a directory containing `tMIN-ADA/` and `tUSDM-ADA/` with their respective archive cursors and segments. An external archive more than two freshness windows behind is marked stale.

### Demo API

The [feed explorer](https://dwelt.web.app/feeds) and [lending demo](https://dwelt.web.app/demo) read from `https://dwelt.trydepth.xyz/api`. Preprod routes default to tMIN. Append `?pair=tusdm-ada` for tUSDM.

[Run locally](../README.md#run-locally) or start the web service after `just build`. Set `DWELT_ORIGIN` in `.env` to a comma-separated list of trusted HTTPS origins. Route `/v1/*`, `/v2/*` and `/health` to the developer API on port 8790 and all other paths to the web service on port 8791.

```sh
docker compose --env-file .env -f off-chain/compose.yaml up --build -d --no-deps web
```

To publish the frontend, run `firebase deploy --only hosting:app` from the repository root. The [Hosting build](../off-chain/Justfile) sets `VITE_API_ORIGIN` to the public server and writes the static site to `off-chain/dist/hosting`. Local builds use the current origin.

| GET route | Response |
| --- | --- |
| `/api/feeds` | Network, manifest, feed identity and current reading |
| `/api/demo/native-history` | Verified price series, synchronization status and gaps |
| `/api/demo/lending-config` | Lending deployment and native feed identity |
| `/api/demo/lending-pool` | Verified Preprod pool, receipt and loan outputs for the selected market |
| `/api/demo/collateral` | Current oracle reading without the separate DEX spot comparison |
| `/api/feeds/mainnet` | Read-only pool catalogue with price, depth and status. Add `?history=cached` to include the charts the server has already prepared. |
| `/api/feeds/mainnet/night-ada` | Spot price, depth and linked reserve history. If history is loading, repeat with `?wait=history` to wait up to eight seconds for it. |

On Preprod, the demo retries transient price and lending read failures through Koios and the primary provider for up to 17 seconds. A rate limit or access denial pauses requests to that provider for one minute. A stale, suspended or invalid reading stops borrowing immediately. The browser can restore recent balances for display while it verifies the current pool.

The browser reads the connected wallet separately from the pool. It stops polling in hidden tabs and during transaction approval and confirmation. Returning to the tab triggers a fresh check. A failed wallet read disables lending actions until balances are verified again.

For temporary failures the browser retries silently after one second, then after three seconds. If both retries fail, it tries to restore the existing connection when the extension still grants access and the account matches. A warning appears only if recovery fails or is unavailable. Background checks continue at increasing intervals up to 30 seconds.

A changed account, network mismatch or explicit refusal clears the session and its saved connection. The user must reconnect before Dwelt reads balances again, even after a reload or a change of market. Wallet recovery never signs or resubmits a transaction.

If system DNS fails, the server can reuse a provider address resolved in the past minute. For the public Koios hostname, it can also retry over DNS over HTTPS. Set `DWELT_CHAIN_DOH=0` in the server environment to disable that fallback.

The [mainnet pool views](../off-chain/src/pool-service.ts) compute prices from pool outputs off-chain. Their 30-minute average requires linked history and at least two reserve changes. They carry no Dwelt feed NFT and cannot authorize Preprod loans.

The demo server refreshes pool prices together every 30 seconds and prepares linked histories in the background. After a restart, it marks cached prices as delayed until the next successful check. It discards snapshots ten minutes after their last successful check.

## Signed reports

The [signed report catalogue](../off-chain/scripts/preprod-feed.mjs) uses a separate trust model. Publishers attest to external observations. The Preprod validators check the publisher and report transition. They cannot independently inspect exchange trades or mainnet UTxOs.

| Pair | Evidence | Expiry |
| --- | --- | --- |
| ADA/USD, BTC/USD, ETH/USD | Fiat trades from Coinbase, Bitstamp and Kraken | 120 seconds after the oldest included trade |
| NIGHT/ADA | Minswap V2 reserve changes | 10 minutes after the last eligible change |
| USDCx/USD | SundaeSwap V3 reserves and Dwelt’s ADA/USD report | Earlier of ADA/USD expiry and 15 minutes after the last eligible change |

The exchange publisher requires at least two fresh venues within 50 basis points. It uses the midpoint of two prices or the median of three, in microdollars. The report retains venue, trade ID, timestamp and price.

The pool publishers use a 15-minute average ending at the latest eligible reserve change. Their validators recompute the average from signed evidence. The USDCx calculation excludes protocol fees from ADA reserves and divides USD per ADA by USDCx per ADA. Pool reports use 12 decimals per whole base token. Polling an unchanged pool cannot extend expiry.

After `just build`, read a signed report from the repository root with `node --env-file-if-exists=.env off-chain/scripts/read-feed.mjs ADA/USD`. Verify the report identity and expiry before using its value.

## Operating a feed

Reading a public feed needs only its manifest and a provider. Publishing costs test ADA. Run a keeper with a dedicated funded Preprod wallet and a private, persistent working directory. Set `CARDANO_NETWORK=preprod`, `MNEMONIC` and a Preprod provider key in the keeper environment. Keep signing credentials out of the frontend.

After [building Dwelt](../README.md#run-locally), set `DWELT` to the absolute repository path. Copy the chosen public manifest into the working directory as `native-feed.json` to follow an existing feed.

```sh
node "$DWELT/off-chain/dist/cli.js" feed-read native-feed.json
node "$DWELT/off-chain/dist/cli.js" feed-keeper native-feed.json
```

- **Registration.** For a new feed, use `feed-register <source.json> native-feed.json` in a new directory. The [example source](../off-chain/preprod-source.json) identifies the tMIN pool. Registration creates Settings when none are supplied and consumes a new seed, producing a different feed identity.
- **Timing.** Keep the Preprod host clock synchronized. Each observation starts at the later of the latest block slot and the first slot allowed by the previous upper bound plus the minimum gap. If the latest block predates that boundary, the keeper waits two seconds past the boundary before building. It checks the provider’s tip age independently and targets 70 seconds for inclusion within the two-minute Settings limit. The six-minute price lifetime still starts at the transaction’s lower bound.
- **Recovery.** Preserve the manifest and pending transaction files together. The keeper checks the chain before resubmitting the same signed transaction. Once the tip reaches expiry, a fresh read of the same unspent feed output lets it rebuild immediately with a 105-second target. Otherwise it checks for confirmation or another keeper’s update and allows 30 seconds for the indexer. Provider failures can trigger a Koios retry. A stale or invalid price cannot trigger a provider switch.
- **Settings.** The owner proposes a pause or restart with `feed-pause` or `feed-unpause`, then runs `feed-apply-settings` after the delay. Each command takes the manifest path.
- **Fees.** Between confirmed updates, `feed-reference native-feed.json` publishes a reusable validator script. The keeper checks it against the feed identity before use. The script output never holds the feed NFT.

| tUSDM observation | Bytes | Fee in test ADA |
| --- | ---: | ---: |
| [Attached script](https://preprod.cardanoscan.io/transaction/cce24b137d27fb5d5e9d917393b298a27e10506871163ff8c241d3b1ad677222) | 5,513 | 0.450929 |
| [Publish reference script](https://preprod.cardanoscan.io/transaction/1fd477f55ea61df295899e1831ed28d12e66e023b5a30d1bd252a080ca8a6978) | 5,064 | 0.378373 |
| [Referenced script](https://preprod.cardanoscan.io/transaction/fca5fc20832d4b44193b39d7ee5061a6160f3fbfbca67d5dbbb04be22d81a94c) | 776 | 0.317061 |

These are individual Preprod transactions during warm-up. Transaction size and fees change as the checkpoint history grows.

### Configuring a composite feed

Use the same `feed-register` command with a [source manifest](../off-chain/preprod-source.json). The top-level `poolAddress` and `source` specify the first pool. Attach the following `aggregation` object for activity tracking on that pool. The values illustrate the configuration format.

```json
{
  "primary": {
    "protocol": "minswap-v2",
    "minDepth": 50000000000,
    "maxIdleMs": 3600000,
    "minChangeBps": 1
  },
  "additional": [],
  "quorum": 1,
  "maxSpreadBps": 100
}
```

For a two-of-three feed, set `quorum` to 2 and supply two entries in `additional`. Each entry has the same four limits as `primary` plus its own `poolAddress` and `source`. A two-pool feed requires both votes. See the [three-source ledger test](../off-chain/src/composite.integration.test.ts) for a complete registration.

- `protocol` accepts `minswap-v2`, `sundae-v3` or `wingriders-rapid`. Use the pool’s payment script hash as the authentication policy for SundaeSwap and Rapid. Set `lpName` to null for SundaeSwap or the 32-byte LP or share name for the other formats.
- `minDepth` is a positive lovelace amount. `maxIdleMs` must exceed `maxStalenessMs`. `minChangeBps` ranges from 1 to 10,000 and `maxSpreadBps` from 1 to 1,000.
- `feed-read` shows the consensus, the reserve balances and the decision for each source. Use the registered policy and feed token when configuring a consumer.

### Monitoring and backfill

Run the following processes separately with read-only credentials. Use a separate archive directory per feed.

```sh
node "$DWELT/off-chain/scripts/monitor-feed.mjs" native-feed.json
node "$DWELT/off-chain/scripts/backfill-feed.mjs" --manifest native-feed.json --state ./archive
```

The archive worker supports `--once`, `--status` and `--export`. The [Compose configuration](../off-chain/compose.yaml) defines separate profiles for the tMIN and tUSDM keepers, monitors, archives and liquidation services.
