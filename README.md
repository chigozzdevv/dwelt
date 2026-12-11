# Dwelt

Dwelt builds time-weighted price feeds from Cardano DEX pools. The validator authenticates the pool, reads its reserves and computes the observation transition on-chain. Any funded wallet can submit an update. Contracts pin a feed NFT and read its TWAP through a reference input.

[Build specification](dwelt.md) · [Native implementation rules](spec/README.md#native-oracle-implementation)

## Use the native pool oracle

```bash
just build
cd off-chain
CARDANO_NETWORK=preprod CARDANO_PROVIDER=koios node dist/cli.js feed-read ../deployments/preprod.json
```

The [public manifest](deployments/preprod.json) identifies the exact network, Settings identity, pool and singleton. The reader derives the feed address and policy from the blueprint and prints both. It works without a signing wallet. A Demeter or Blockfrost credential can be supplied through the standard environment keys when operating a keeper.

Native Preprod registration confirmed in [transaction `0eb58bc3…`](https://preprod.cardanoscan.io/transaction/0eb58bc3fd8e1f816f07ef8e41404953458a230268abed16cd498451aea215dc). Its policy is `394ad4015adafaaa412b22faf700bdb98d902da5a3d2e7f5a07bbf0b` and its token name is `f9e524c1f215fd93408a393a6dab77096c1ee2cd4e5758b53e79640b`. The keeper runs on the VPS with independent read-only monitoring. The native perpetual consumer has a [100 test ADA LP offer](https://preprod.cardanoscan.io/transaction/844f22037a499eeb5b59571d52c7b139a177cc7e157ce965046177d846683aec).

A separate Preprod trader [opened](https://preprod.cardanoscan.io/transaction/874eb6d768e818572729d6cbf542e995abfba5dc965eea8f8e3e76069128bcbc) and [settled](https://preprod.cardanoscan.io/transaction/d1eab0bb9cb88a9eb8914a754922a193c9967e2e800db12767694eeccaff8abc) a native perp using the configured 30-minute window and five warm-up confirmations on December 11, 2026. The position posted 5 test ADA of margin and used the same pinned native feed as the default demo.

The [first native observation](https://preprod.cardanoscan.io/transaction/8b1eb91b16d0e26ffcf68e92afbfe1f029488889d2e3ee014b7bb6a389a0f416) paid 0.452237 test ADA in transaction fees for 5,501 bytes with the script attached directly. Fees depend on the datum, execution and witness size.

Verification from a fresh public checkout at `284ccc5` passed `just build` and `CARDANO_INIT_REQUIRE_DEVNET=1 just test`, including 112 Aiken tests, 122 off-chain unit tests and six ledger integration tests. The public feed was also read with only `CARDANO_NETWORK=preprod` and `CARDANO_PROVIDER=koios`, without a wallet or API credential.


The Preprod source is a Minswap V2 **tMIN/ADA testnet pool**. Its reserve ratio prices test tokens in test ADA. The token has no published decimal metadata. The configuration displays one raw token unit using `baseDecimals: 0`. Production token prices require a deployment against a verified mainnet pool. The default consumer demo at `/demo` selects a native feed for its configured network. `/feeds` shows its state, depth, cost estimates and confirmed feed history without connecting a wallet.

### Register and operate a feed

Use a dedicated funded testnet wallet in a private working directory. `INDEXER_URL` selects an existing local devnet when populated. On Preprod, supply `CARDANO_NETWORK=preprod`, `MNEMONIC`, and the standard provider credential in the private environment.

```bash
node /path/to/dwelt/off-chain/dist/cli.js feed-register /path/to/dwelt/off-chain/preprod-source.json native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-read native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-observe native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-keeper native-feed.json
```

Registration initializes Settings when the source has none. Publication uses the pool reference and Settings reference, and the validator computes the next state. A keeper pays transaction fees but has no authorized price-signing role. Each feed's pending signed transaction and manifest must be kept on persistent storage for restart recovery.

The default native Settings use a two-minute minimum sampling gap, a two-minute maximum validity width, a 50-basis-point movement limit per minute after warm-up, 50,000 ADA minimum quote depth, five-minute checkpoints, 36 retained checkpoints and five warm-up confirmations. The Preprod reader requests a 30-minute window, which starts after warm-up. Actual usable history takes time to accumulate from registration. An observation records the currently authenticated pool, which can retain unchanged reserves during an idle period.

```bash
node /path/to/dwelt/off-chain/dist/cli.js feed-pause native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-apply-settings native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-unpause native-feed.json
```

Apply the pending Settings proposal after its delay. Unpausing also requires applying the proposal.

### Read from a Cardano contract

```aiken
use reader.{anchor_ok, cost_to_move, read}

let reading = read(tx, feed_policy, feed_name, window_ms, max_staleness_ms, warmup)
expect reading.depth >= required_depth
expect anchor_ok(reported_price, reading, max_deviation_bps)
let round_cost = cost_to_move(reading.depth, 1000)
```

The reader verifies the exact feed address and NFT, warm-up, available checkpoints and freshness across the consumer transaction. Prices use a scale of `10^12` quote atomic units per base atomic unit. Depth and cost use quote atomic units. The cost formula estimates one arbitrage round for a constant-product pool, excludes fees and assumes arbitrage restores the reference price after a push. It provides no guaranteed total attack cost.

Native on-chain history starts at registration and resets after an excessive gap. The chart reads confirmed observations through `/api/demo/native-history`, pinned to the active feed's policy and token name. It shows pool samples, confirmed price steps and TWAP values evaluated at confirmation. Warm-up, resets and expired intervals break the affected tracks. The chart stops at the last archived confirmation, uses UTC timestamps and offers an explicitly labelled basis-point scale for small movements. It cannot reconstruct observations that were never published.

The chart API uses the same verification rules as the backfill worker and waits for 12 additional blocks. Its first request starts background catch-up and returns a loading status. The backend retains up to 1,440 verified observations for the chart and keeps provider credentials on the server. Archived chart data therefore trails the latest feed state shown in the market header.

### Archive published native observations

```bash
CARDANO_NETWORK=preprod CARDANO_PROVIDER=koios node off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native"
CARDANO_NETWORK=preprod CARDANO_PROVIDER=koios node off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native" --status
CARDANO_NETWORK=preprod CARDANO_PROVIDER=koios node off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native" --export
```

The worker waits for 12 additional blocks, verifies that registration consumes the declared seed and each subsequent update consumes the previous exact feed output. It checks the feed assets, datum, block confirmation and recorded validity interval. It writes bounded history segments and an atomic cursor, then resumes after a restart. A changed checkpoint stops advancement and preserves the saved history. Export includes actual prices, pending samples, depth, usable averages and explicit reset or freshness gaps.

The Compose `native` profile runs the keeper, independent monitor and native backfill worker. Place the funded keeper's private `.env` and manifest under `native/`, the provider-only environment under `monitor-demeter/`, and writable archive storage under `native-archive/`. The monitor and archive receive the manifest read-only and have no signing wallet.

```bash
docker compose --profile native up -d native native-monitor native-backfill
```

## Additional signed feed services

The exchange publishers and cross-network pool reports below require an authorized Dwelt publisher for each feed. Their reports use a separate trust model from the native same-chain pool oracle. The explicit `/demo?market=direct` path opens the existing signed ADA/USD experiment. `/demo?market=pool` opens the earlier pool-plus-USD fixture configuration.


## Read the public ADA/USD feed

Dwelt operates a shared ADA/USD publisher on Cardano Preprod. A consuming contract pins the script address and singleton token, reads the report through a reference input, and checks its expiry. [First confirmed report](https://preprod.cexplorer.io/tx/7fdac3aa85de7aadba8e9973250ea7bccd2dc29ad0adfa60399632bcf4253c4d)

The publisher checks timestamped ADA/USD trades from Coinbase, Bitstamp and Kraken. It needs at least two fresh, agreeing venues and signs a Cardano transaction containing the calculated mark and the trades it used. The publisher validator checks authorization and the report update. The perp validator reads the pinned report and requires it to be valid for the entire trade transaction.

| Field | Preprod value |
| --- | --- |
| Script address | `addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6` |
| Policy ID | `01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6` |
| Token name | `4144` (`AD`) |
| Maximum report age | 120 seconds |

The read-only example uses public Koios and needs no wallet or publisher credentials. It prints the latest confirmed report, its freshness, source trades and recent confirmed history. Prices are in microdollars and timestamps are in Unix milliseconds.

```sh
just build-on-chain
just build-off-chain
node off-chain/scripts/read-ada.mjs
```

Export the full published history from the first Preprod report through the latest confirmed report. Use `--through <transaction-hash>` with `--history` to repeat an export at an exact endpoint. The export includes transaction IDs, source evidence, confirmation times and intervals when no report was fresh.

```sh
node off-chain/scripts/read-ada.mjs --history > dwelt-ada-preprod.json
```

For an independent comparison with exchange activity, the standalone command below exports Coinbase ADA/USD candles for a chosen time range, including dates before Dwelt's first publication.

```sh
node off-chain/scripts/market-history.mjs --from 2026-12-11T00:00:00Z --to 2026-12-11T01:00:00Z
```

## Read the Preprod feed catalog

The catalog lists the public oracle identities and source types for ADA/USD, BTC/USD, ETH/USD, USDCx/USD and NIGHT/ADA. Pass one pair to read its latest confirmed report, evidence and expiry. A funded publisher can be listed with `missing` status while it waits for its first eligible observation. An expired report retains its original price and timestamp.

```sh
node off-chain/scripts/read-feed.mjs
node off-chain/scripts/read-feed.mjs BTC/USD
node off-chain/scripts/read-feed.mjs NIGHT/ADA
```

The reader uses public Preprod data and needs no signing wallet. Set `DEMETER_API_KEY` to use a Preprod Demeter port for reads. Integer `price` values use the `decimals` from the catalog. BTC/USD and ETH/USD read fiat spot trades. NIGHT/ADA and USDCx/USD use signed mainnet pool observations, and the latter uses Dwelt ADA/USD to convert the pool ratio into dollars. [Publication and freshness rules](spec/README.md#additional-preprod-feeds)

## Local development

Install [just](https://just.systems), [Aiken v1.1.24](https://aiken-lang.org/installation-instructions), Node.js 22.12+ with npm, and [Yaci DevKit 0.12.0](https://devkit.yaci.xyz/getting-started/npm).

```sh
just build
CARDANO_INIT_REQUIRE_DEVNET=1 just test
```

For an interactive native demo, start a persistent devnet in one terminal.

```sh
just -f devnet/Justfile dev
```

Copy `off-chain/.env.example` to `off-chain/.env.local` and set `MNEMONIC` to a dedicated local wallet. The fixture registration funds it through the local faucet, deploys Settings and an economic constant-product test pool, and records its native feed identity.

```sh
just -f off-chain/Justfile cli feed-register fixture
just -f off-chain/Justfile cli feed-keeper
```

Run `just frontend` in another terminal. Open `/feeds` for the oracle and `/demo` for its Trade and LP consumer.

1. On **LP**, connect a funded devnet wallet and post an ADA offer.
2. On **Trade**, connect another funded wallet. Choose long or short, enter ADA margin, and select leverage or enter a native-token size. The ticket calculates exposure from the fresh Dwelt TWAP and matches an LP reserve covering its entry value.
3. Open a position after warm-up and history collection. Its entry is computed against the pinned feed. The native consumer supports adding margin and closing against a fresh TWAP. Settlement bounds profit by the LP reserve and loss by the trader's margin.

The native ticket offers leverage presets through 10× and manual size entry. These controls calculate exposure. The native contract's economic bound is its funded LP reserve. Each position consumes one LP offer.

```sh
just -f off-chain/Justfile cli feed-read
just -f off-chain/Justfile cli feed-swap native-feed.json ada 250000000
```

The test pool applies a 0.3% swap fee and preserves its constant-product invariant. The devnet integration test executes a spike and reversal, a sustained move, an authorized off-anchor report, Settings pause/resume, and native perp entry/settlement. It verifies warm and stale prices are refused. On-chain checkpoints and the archive record prices only after actual observations are published.

### Signed ADA/USD experiment

The separate exchange-publisher demonstration uses the explicit `/demo?market=direct` URL. Its source observations and authorization are specified in [the signed feed rules](spec/README.md#direct-adausd-market).

```sh
just -f off-chain/Justfile cli ada-init
just -f off-chain/Justfile cli deploy-ada
just -f off-chain/Justfile cli ada-keeper
```

Its `ada-quote` command reads exchanges, `ada-publish` publishes once and `ada-status` reads the on-chain report. `price-proof` returns that report's output, validity interval and venue evidence. Keep `ada-publisher.json` and `ada-market.json` with the operator configuration. Earlier composite pool and fixture markets use `deployment.json`, the `pool` CLI prefix and `/demo?market=pool`.

## Publish Dwelt's USD reference

`usd-quote` reads USDC/USD trades from Gemini, Bitstamp and Kraken and requires at least two fresh venues to calculate the USDCx redemption-based reference. It works without a wallet or a Cardano provider. `usd-init` publishes the first report. `usd-publish` submits a newer report once, and `usd-keeper` polls for updates. `usd-status` reads the current on-chain report, its source evidence and the oracle identity a market can pin.

```sh
just -f off-chain/Justfile cli usd-quote
just -f off-chain/Justfile cli usd-init
just -f off-chain/Justfile cli usd-keeper
just -f off-chain/Justfile cli usd-status
```

Build the blueprint and use a dedicated, funded publisher wallet with a separate ADA collateral output for transactions. The CLI locks 4 ADA in the publisher state and saves its identity to `off-chain/usd-publisher.json`. Keep that file with the operator configuration. The root `.env` supplies the local devnet endpoint. Public networks use the selected `CARDANO_NETWORK` and a configured chain provider when the local endpoint is blank.

The publisher reports the redemption-based USD value of the exact mainnet USDCx asset. The fixture market continues to use its simulated token. A USD perp that uses this publisher must pin its reported oracle identity and an eligible ADA/USDCx pool on the same network. [Publisher specification](spec/README.md#dwelt-usd-publisher)

## Operate the ADA/USD feed on Preprod

Build Dwelt and use a dedicated publisher wallet funded with Preprod test ADA. The publisher locks 4 test ADA in its report output and needs a separate ADA-only output for collateral, plus funds to pay update fees. Keep the publisher's wallet and state files in a private directory.

```sh
just build-on-chain
just build-off-chain
mkdir -m 700 -p .env.dwelt-preprod
cd .env.dwelt-preprod
```

Create a private `.env` in that directory with `CARDANO_NETWORK=preprod` and the operator wallet's `MNEMONIC`. Set `CARDANO_PROVIDER=koios` to use public Preprod Koios for the initial deployment check, or use a Preprod Demeter Blockfrost-compatible port with its `DEMETER_API_KEY`. Verify the chain connection and exchanges from the keeper host. [Cardano test ADA faucet](https://docs.cardano.org/cardano-testnet/tools/faucet/) · [Demeter provider](https://demeter.run/docs/blockfrost)

```sh
node ../off-chain/dist/cli.js ada-quote
INDEXER_URL= node ../off-chain/dist/cli.js ada-init
INDEXER_URL= node ../off-chain/dist/cli.js ada-status
INDEXER_URL= node ../off-chain/dist/cli.js ada-keeper
```

`ada-init` records the publisher identity in `ada-publisher.json`. Keep that file and any `ada-pending.json` in the keeper's private state directory. The pending record lets the keeper resume the same signed transaction after a restart. Run one keeper per feed.

If the host's DNS resolver cannot reach the exchange domains, set `DWELT_EXCHANGE_DOH=1` in the keeper's environment to resolve the ADA/USD venues over HTTPS. Run `DWELT_EXCHANGE_DOH=1 node ../off-chain/dist/cli.js ada-quote` to test that path separately. Exchange requests still verify the venue certificates and Dwelt still requires two fresh, agreeing venues.

### Keep the publisher running

Build the container from the compiled off-chain package and deploy [the Compose configuration](off-chain/compose.yaml) alongside private `state/` and `monitor/` directories writable by container UID 1000. The keeper's `state/` directory holds its private `.env` and publisher identity. Start these services with `docker compose up -d keeper monitor`. The monitor has its own volume and uses a read-only chain connection without access to the signing key.

```sh
docker build -t dwelt-offchain:preprod off-chain
docker compose logs --tail=30 monitor
docker compose exec monitor node /app/scripts/monitor-ada.mjs --summary --state /monitor/ada-monitor.json
```

The monitor records freshness, unobserved time, chain-provider failures and source-to-confirmation delay. To send alerts on state changes, set `DWELT_MONITOR_WEBHOOK_URL` to an approved HTTPS endpoint in the Compose environment. For an independent datum-capable backup, provision and verify a Preprod provider port first. A configured Demeter port can read or publish through the same feed identity. For the keeper, remove `CARDANO_PROVIDER=koios` and set `DEMETER_API_KEY` to that port's key in its private environment before restarting it. `DWELT_CHAIN_DOH=1` enables the scoped DNS-over-HTTPS route for Koios when the host resolver fails.

To measure Demeter alongside Koios, create a private `monitor-demeter/` directory writable by container UID 1000 and add a private `.env` containing `DEMETER_API_KEY`. The two monitors use separate state files. The Koios check runs every 90 seconds to conserve the public quota. The Demeter monitor checks every 15 seconds.

```sh
docker compose up -d --no-deps monitor-demeter
docker compose logs --tail=20 monitor-demeter
docker compose exec -T monitor-demeter node /app/scripts/monitor-ada.mjs --summary --state /monitor/ada-monitor.json
```

### Archive confirmed reports

Create a private `backfill/` directory writable by container UID 1000 alongside `state/` and `monitor/`. The `backfill` Compose service reads Preprod data independently of the signer. It uses Demeter when the port key is configured in `monitor-demeter/.env` and Koios otherwise. It starts at Dwelt's first report, saves verified publications to its mounted directory, and resumes from its saved checkpoint when you restart it or change providers.

```sh
docker compose up -d --no-deps backfill
docker compose logs --tail=20 backfill
docker compose exec -T backfill node /app/scripts/backfill-ada.mjs --state /archive --status
docker compose exec -T backfill node /app/scripts/backfill-ada.mjs --state /archive --export > dwelt-ada-preprod.json
```

The archive waits for 12 additional blocks before recording a report and rechecks its last saved block before adding more. A mismatch stops advancement and appears in the worker logs for investigation. The live reader can show recent reports before the archive reaches them. Keep the archive directory on persistent storage. The exchange candle export stays separate from confirmed Dwelt reports.

### Operate the additional Preprod feeds

Create a dedicated wallet and private writable directory under `markets/` for each of `btc`, `eth`, `usdcx` and `night`. Each directory needs its own `.env` with the same Preprod settings as the ADA/USD keeper and a distinct `MNEMONIC`. Fund each wallet with Preprod test ADA and a separate ADA-only UTxO for collateral. Build the blueprint and off-chain image before starting the services. The new keepers reserve the feed identity and wait for eligible prices on startup.

```sh
docker compose up -d --no-deps btc eth usdcx night
docker compose logs --tail=20 btc eth usdcx night
docker compose exec -T btc node /app/dist/cli.js btc-status
docker compose exec -T night node /app/dist/cli.js night-status
```

Keep one writer and one state directory per feed. The `*-publisher.json` file pins the original seed, and `*-pending.json` lets a restart recover a signed transaction. Run `*-quote` from a configured environment to check the source without signing. Public readers use the pinned [feed catalog](off-chain/scripts/preprod-feed.mjs).

## Pool-derived feeds on Preprod

Run `just -f off-chain/Justfile cli inspect-preprod` for a read-only check of the public Minswap tADA/tUSDM pool and the historical Charli3 ADA/USD reference. It works without a wallet, deployment or provider key. The date and expiry belong to the reported observation. [Public source checks](spec/README.md#preprod-ada-price-sources)

The pool-derived setup requires an active pool and a verified conversion report for the exact quote token. The existing Preprod tUSDM pool and the historical Charli3 report do not satisfy those requirements together.

For the existing MIN/ADA market configuration, stop the local devnet so its endpoint no longer takes precedence. Set `CARDANO_NETWORK=preprod`, configure `BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY` server-side and use a funded Preprod test wallet for deployment. Start with a separate deployment file or preserve the previous one before switching. [MIN/ADA source configuration](off-chain/preprod-source.json)

```sh
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli deploy preprod-source.json
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli keeper
CARDANO_NETWORK=preprod just frontend
```

## Project layout

- `on-chain/` builds the Aiken validators into the generated `blueprint/plutus.json`.
- `off-chain/src/` contains the CLI, oracle, market transaction builders and tests.
- `off-chain/client/` contains the landing page at `/` and the React demo at `/demo`, with its chart and CIP-30 wallet integration.
- `devnet/` runs Yaci and publishes its connection values to the root `.env`.
- [Protocol specification](dwelt.md)
