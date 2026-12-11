# Dwelt

Dwelt publishes a direct ADA/USD price oracle from timestamped trades on Coinbase, Bitstamp and Kraken. The perpetual market reads Dwelt's confirmed report when it opens, closes or liquidates a position. Traders post margin in ADA and receive payouts in ADA. Dwelt also builds price history from authenticated Cardano DEX pools.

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

The reader uses public Preprod data and needs no signing wallet. Set `DEMETER_API_KEY` to use a Preprod Demeter port for reads. Integer `price` values use the `decimals` from the catalog. BTC/USD and ETH/USD read fiat spot trades. NIGHT/ADA and USDCx/USD use signed mainnet pool observations, and the latter uses Dwelt ADA/USD to convert the pool ratio into dollars. [Publication and freshness rules](dwelt.md#additional-preprod-feeds)

## Local development

[Trade and LP](http://127.0.0.1:5173/demo) run on a local Cardano devnet with live exchange observations. Separate fixture deployments use controlled test prices for repeatable settlement tests.

Install [just](https://just.systems), [Aiken v1.1.24](https://aiken-lang.org/installation-instructions), Node.js 22.12+ with npm, and [Yaci DevKit 0.12.0](https://devkit.yaci.xyz/getting-started/npm).

```sh
just build
CARDANO_INIT_REQUIRE_DEVNET=1 just test
```

For an interactive demo, start a persistent devnet in one terminal.

```sh
just -f devnet/Justfile dev
```

Copy `off-chain/.env.example` to `off-chain/.env.local` and set `MNEMONIC` to a dedicated local publisher wallet. Initialization can fund an empty wallet through the local faucet. Run the publisher and create the market from its first confirmed report.

```sh
just -f off-chain/Justfile cli ada-init
just -f off-chain/Justfile cli deploy-ada
just -f off-chain/Justfile cli ada-keeper
```

Run `just frontend` in a third terminal and open `/demo` at the printed URL. `ada-quote` reads the exchanges without a wallet, `ada-publish` publishes once and `ada-status` reads the current on-chain report. The keeper needs two agreeing trades within the 120-second age limit.

1. On **LP**, connect a funded devnet wallet and post an ADA offer.
2. On **Trade**, connect a second funded wallet. Choose long or short, enter ADA margin, and select leverage. For example, 5 ADA of margin at 10× opens a 50 ADA position and requires an LP offer of at least 50 ADA. Review the estimated entry and liquidation prices before signing. Traders can add margin or close. Anyone can submit a liquidation if equity reaches maintenance.
3. On **Trade**, the step chart shows when each Dwelt mark became usable on Cardano. A step starts when the report is confirmed and ends at replacement or expiry. If a report expires before the next confirmation, the line breaks. Switch to candles to see the first, highest, lowest and last marks that were usable at confirmation in each 5-minute, 15-minute or hourly interval. If the current report expires, the ticket keeps its last known mark visible and waits for a fresh report. Use `ada-status` to inspect the trades underlying that mark.

Each position uses one LP reserve. The local defaults are 10× maximum leverage, 5% maintenance and a 15-minute outage delay. Stale prices block opening, ordinary settlement and liquidation. Traders can still add margin. After an extended, provable outage either participant can recover posted collateral, forfeiting unrealized P&L. Shared LP liquidity and funding payments are outside the current market.

Read the active deployment without a signing wallet.

```sh
just -f off-chain/Justfile cli status
just -f off-chain/Justfile cli list
just -f off-chain/Justfile cli price-proof
```

For direct ADA/USD, `price-proof` prints the exact Dwelt report output, price scale, validity interval and venue evidence for a transaction. Keep `off-chain/ada-publisher.json` and `off-chain/ada-market.json` with the operator configuration. Earlier pool and fixture markets use `off-chain/deployment.json`. Open them through `/demo?market=pool` or use the `pool` CLI prefix, for example `cli pool list`. Their fixture commands are `deploy-fixture` and `fixture-keeper`.

## Publish Dwelt's USD reference

`usd-quote` reads USDC/USD trades from Gemini, Bitstamp and Kraken and requires at least two fresh venues to calculate the USDCx redemption-based reference. It works without a wallet or a Cardano provider. `usd-init` publishes the first report. `usd-publish` submits a newer report once, and `usd-keeper` polls for updates. `usd-status` reads the current on-chain report, its source evidence and the oracle identity a market can pin.

```sh
just -f off-chain/Justfile cli usd-quote
just -f off-chain/Justfile cli usd-init
just -f off-chain/Justfile cli usd-keeper
just -f off-chain/Justfile cli usd-status
```

Build the blueprint and use a dedicated, funded publisher wallet with a separate ADA collateral output for transactions. The CLI locks 4 ADA in the publisher state and saves its identity to `off-chain/usd-publisher.json`. Keep that file with the operator configuration. The root `.env` supplies the local devnet endpoint. Public networks use the selected `CARDANO_NETWORK` and a configured chain provider when the local endpoint is blank.

The publisher reports the redemption-based USD value of the exact mainnet USDCx asset. The fixture market continues to use its simulated token. A USD perp that uses this publisher must pin its reported oracle identity and an eligible ADA/USDCx pool on the same network. [Publisher specification](dwelt.md#dwelt-usd-publisher)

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

Run `just -f off-chain/Justfile cli inspect-preprod` for a read-only check of the public Minswap tADA/tUSDM pool and the historical Charli3 ADA/USD reference. It works without a wallet, deployment or provider key. The date and expiry belong to the reported observation. [Public source checks](dwelt.md#preprod-ada-price-sources)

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
