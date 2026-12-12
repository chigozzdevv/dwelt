# Dwelt

Dwelt builds time-weighted price feeds from Cardano DEX pools. The validator authenticates the pool, reads its reserves and computes the observation transition on-chain. Any funded wallet can submit an update. Contracts pin a feed NFT and read its TWAP through a reference input.

**Team** DWELT · **Member** Ukpaa Chigozie

[Build specification](dwelt.md) · [Native implementation rules](spec/README.md#native-oracle-implementation)

## Use the native pool oracle

```bash
just build
cd off-chain
CARDANO_NETWORK=preprod node dist/cli.js feed-read ../deployments/preprod.json
CARDANO_NETWORK=preprod node dist/cli.js feed-read ../deployments/preprod-tusdm.json
```

Each public manifest identifies the exact network, Settings identity, pool and singleton. The reader derives the feed address and policy from the blueprint and prints both. It works without a signing wallet. Set `DEMETER_API_KEY` in `off-chain/.env.local` for the demo and CLI. On Preprod, Demeter is the default even if a direct Blockfrost project is also configured. The SDK uses Demeter's Blockfrost-compatible API. For direct Blockfrost access use `BLOCKFROST_PROJECT_ID` and select `CARDANO_PROVIDER=blockfrost` when both keys are present.

With no credentials, read-only Preprod commands can use public Koios. Set `CARDANO_PROVIDER=koios` to explicitly select it in the CLI. A local `INDEXER_URL` still takes precedence. The native keeper, monitor, demo and price history try their primary first on every request. A failed backup gets a 60-second cooldown. A stale price does not trigger a switch.

| Preprod oracle | Manifest | Registration | Use |
|---|---|---|---|
| [tMIN/ADA](http://127.0.0.1:5173/feeds) | [preprod.json](deployments/preprod.json) | [`0eb58bc3…`](https://preprod.cardanoscan.io/transaction/0eb58bc3fd8e1f816f07ef8e41404953458a230268abed16cd498451aea215dc) | Lending collateral |
| [tUSDM/ADA](http://127.0.0.1:5173/feeds?pair=tusdm-ada) | [preprod-tusdm.json](deployments/preprod-tusdm.json) | [`3eef5f15…`](https://preprod.cardanoscan.io/transaction/3eef5f15fbc5a2d4e5bb57415b1f06798f2e5e696746bc1cdbcde4ce8c2a94a8) | Lending collateral |

Both feeds use Preprod Minswap V2 reserves and quote test ADA per test token. tUSDM uses six decimals. The tUSDM/ADA price has no USD conversion. Each feed has its own Settings, keeper, monitor and archive. A newly registered feed requires five confirmations followed by a full 30-minute window. Only a live reading has a consumable TWAP. Each lending market pins its own feed and rejects the other market’s loans and receipts.

The [first native observation](https://preprod.cardanoscan.io/transaction/8b1eb91b16d0e26ffcf68e92afbfe1f029488889d2e3ee014b7bb6a389a0f416) paid 0.452237 test ADA in transaction fees for 5,501 bytes with the script attached directly. Fees depend on the datum, execution and witness size.

The tMIN token has no published decimal metadata, so the configuration uses raw token units with `baseDecimals: 0`. The interface groups tiny prices for readability. Select **ADA per 100M tMIN** to see the exact price per token. Collateral inputs always use individual tokens. `/feeds` shows state, depth, cost estimates and confirmed history without connecting a wallet.

### Explore mainnet pools

Run `just -f off-chain/Justfile frontend` and open [the feed selector](http://127.0.0.1:5173/feeds). The default view follows the native feed used by lending. Select a mainnet pair to inspect its Minswap V2 pool without connecting a wallet. For example, [NIGHT/ADA](http://127.0.0.1:5173/feeds?pair=night-ada) opens directly.

The [catalogue](off-chain/src/feed-catalog.ts) pins NIGHT, USDM, USDA, IAG, SNEK, MIN, DJED, STRIKE, iUSD, LQ, USDCx and WMTX against ADA. These views use read-only Cardano queries. They have no mainnet Dwelt feed NFT and cannot authorise transactions in the Preprod lending demo. See [pool research and publication costs](spec/feed-research.md).

| GET route | Result |
|---|---|
| `/api/feeds` | The existing native oracle reading for the configured lending network |
| `/api/feeds?pair=tusdm-ada` | Native tUSDM/ADA on Preprod. The same query selects its archive at `/api/demo/native-history` and its lending deployment at `/api/demo/lending-config` |
| `/api/feeds/mainnet` | All 12 pinned pools with output times, spot prices, ADA depth and individual status |
| `/api/feeds/mainnet/night-ada` | One pool plus linked reserve history and the 30-minute pool average when available |

Use the Vite dev or preview server for the API. A static file host alone cannot answer these requests. Replace `night-ada` with any `id` from the list. Spot and average prices are integer strings in quote atomic units per base atomic unit scaled by `priceScale`. Multiply by `10^(baseDecimals - quoteDecimals)` and divide by `priceScale` to get ADA per whole token. Depth is in lovelace.

The server batches and caches current reads for 30 seconds on demand. It checks the chain tip, pool script, authentication token, LP identity, exact assets, datum balances and minimum depth. A pool output aged 30 minutes or more is marked `inactive`. A failed refresh marks cached prices `delayed` for up to ten minutes from the last successful check. An absent or invalid pool is `unavailable`. The time of the last check is separate from the pool output time.

History loads independently. Poll the detail route while `history.status` is `loading`. The server examines up to 64 recent LP transactions and follows linked pool states backwards from the current output. The pool TWAP uses elapsed time between states, ending at the latest output. It requires a complete 30-minute window, two distinct reserve changes and no interval longer than the window. Missing averages are `null`. This series is for market observation and omits the native oracle's confirmation and movement filters.

### Register and operate a feed

Use a dedicated funded testnet wallet in a private working directory. `INDEXER_URL` selects an existing local devnet when populated. On Preprod, supply `CARDANO_NETWORK=preprod`, `MNEMONIC`, and the standard provider credential in the private environment.

```bash
node /path/to/dwelt/off-chain/dist/cli.js feed-register /path/to/dwelt/off-chain/preprod-source.json native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-read native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-observe native-feed.json
node /path/to/dwelt/off-chain/dist/cli.js feed-keeper native-feed.json
```

Registration initializes Settings when the source has none. Publication uses the pool reference and Settings reference, and the validator computes the next state. A keeper pays transaction fees but has no authorized price-signing role. Each feed's pending signed transaction and manifest must be kept on persistent storage for restart recovery.

To reduce observation fees, stop the keeper between confirmed updates and run `node /path/to/dwelt/off-chain/dist/cli.js feed-reference native-feed.json` with its wallet. This publishes the validator in a separate wallet output and leaves test ADA there while it is used. Restart the keeper with the same directory. Keep `native-feed.json.reference.json` beside the manifest. If interrupted, rerun the command with its `.reference-pending.json` file intact to resume the same transaction. Repeating the command after success verifies the existing script. Protect that output from other wallet software. The public feed manifest and lending configuration stay unchanged.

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
CARDANO_NETWORK=preprod node --env-file-if-exists=off-chain/.env.local off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native"
CARDANO_NETWORK=preprod node --env-file-if-exists=off-chain/.env.local off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native" --status
CARDANO_NETWORK=preprod node --env-file-if-exists=off-chain/.env.local off-chain/scripts/backfill-feed.mjs --manifest deployments/preprod.json --state "$HOME/.local/share/dwelt/native" --export
```

The worker waits for 12 additional blocks, verifies that registration consumes the declared seed and each subsequent update consumes the previous exact feed output. It checks the feed assets, datum, block confirmation and recorded validity interval. It writes bounded history segments and an atomic cursor, then resumes after a restart. A changed checkpoint stops advancement and preserves the saved history. Export includes actual prices, pending samples, depth, usable averages and explicit reset or freshness gaps.

The Compose `native` profile runs the keeper, independent monitor and native backfill worker. Place the funded keeper's private `.env` and manifest under `native/`, the provider-only environment under `monitor-demeter/`, and writable archive storage under `native-archive/`. The monitor and archive receive the manifest read-only and have no signing wallet.

The `tusdm` profile uses `tusdm/.env`, `tusdm/native-feed.json` and `tusdm-archive/`. To operate the existing feed, copy its public manifest into that directory as `native-feed.json`, supply a separate funded testnet wallet and start `docker compose --profile tusdm up -d tusdm tusdm-monitor tusdm-backfill`. Running `feed-register` with a fresh seed creates another feed identity.

With a Preprod Blockfrost or Demeter primary, the keeper can retry failed reads and transaction preparation through Koios. Set `KOIOS_API_TOKEN` in each keeper's private environment for authenticated backup access. Check the quota from the keeper host. A rate-limited backup cannot cover an outage. The [keeper timing rules](spec/README.md#native-oracle-implementation) allow earlier updates on a recent chain tip, which can increase daily transaction counts. Neither the expiry nor the average price window changes.

```bash
docker compose --profile native up -d native native-monitor native-backfill
```

## Additional signed feed services

The exchange publishers and cross-network pool reports below require an authorized Dwelt publisher for each feed. Their reports use a separate trust model from the native same-chain pool oracle. The lending demo consumes its pinned native feed.


## Read the public ADA/USD feed

Dwelt operates a shared ADA/USD publisher on Cardano Preprod. A consuming contract pins the script address and singleton token, reads the report through a reference input, and checks its expiry. [First confirmed report](https://preprod.cexplorer.io/tx/7fdac3aa85de7aadba8e9973250ea7bccd2dc29ad0adfa60399632bcf4253c4d)

The publisher checks timestamped ADA/USD trades from Coinbase, Bitstamp and Kraken. It needs at least two fresh, agreeing venues and signs a Cardano transaction containing the calculated mark and the trades it used. The publisher validator checks authorization and the report update. Consumers pin the exact report identity and require it to be valid across their transaction interval.

| Field | Preprod value |
| --- | --- |
| Script address | `addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6` |
| Policy ID | `01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6` |
| Token name | `4144` (`AD`) |
| Maximum report age | 120 seconds |

The read-only example uses Demeter when `DEMETER_API_KEY` is available and public Koios otherwise. It needs no wallet or publisher credentials. It prints the latest confirmed report, its freshness, source trades and recent confirmed history. Prices are in microdollars and timestamps are in Unix milliseconds.

```sh
just build-on-chain
just build-off-chain
node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-ada.mjs
```

Export the full published history from the first Preprod report through the latest confirmed report. Use `--through <transaction-hash>` with `--history` to repeat an export at an exact endpoint. The export includes transaction IDs, source evidence, confirmation times and intervals when no report was fresh.

```sh
node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-ada.mjs --history > dwelt-ada-preprod.json
```

## Read the Preprod feed catalog

The catalog lists the public oracle identities and source types for ADA/USD, BTC/USD, ETH/USD, USDCx/USD and NIGHT/ADA. Pass one pair to read its latest confirmed report, evidence and expiry. A funded publisher can be listed with `missing` status while it waits for its first eligible observation. An expired report retains its original price and timestamp.

```sh
node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-feed.mjs
node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-feed.mjs BTC/USD
node --env-file-if-exists=off-chain/.env.local off-chain/scripts/read-feed.mjs NIGHT/ADA
```

The reader uses public Preprod data and needs no signing wallet. Set `DEMETER_API_KEY` to use a Preprod Demeter port for reads. Integer `price` values use the `decimals` from the catalog. BTC/USD and ETH/USD read fiat spot trades. NIGHT/ADA and USDCx/USD use signed mainnet pool observations, and the latter uses Dwelt ADA/USD to convert the pool ratio into dollars. [Publication and freshness rules](spec/README.md#additional-preprod-feeds)

## Use the lending demo

Start `just -f off-chain/Justfile frontend` with `CARDANO_NETWORK=preprod` and a standard read-provider credential in `off-chain/.env.local`. Open [Borrow](http://127.0.0.1:5173/demo#borrow) and select **tMIN** or **tUSDM** inside the collateral field. Switching markets clears the amounts and loads that market's price, borrowing limit, liquidity and positions. The pool selector on Markets and Supply follows the same choice. Signing takes place in the connected Preprod wallet.

Try the [tMIN preview](http://127.0.0.1:5173/demo#preview) or [tUSDM preview](http://127.0.0.1:5173/demo?pair=tusdm-ada#preview) without a wallet. Edit collateral to see how the current Preprod TWAP and available liquidity limit borrowing. Exiting the preview discards example amounts. The **One spike** simulation at `/#how` separately illustrates how a spot price would allow an 80 ADA loan while the Dwelt average keeps the limit at 72 ADA.

Dwelt supplied 500 test ADA per pool and used one dedicated Preprod wallet to [acquire collateral](https://preprod.cardanoscan.io/transaction/f46fe9056b7dfd46a81b3692735edd64077c7e4fe79a7b4c249ca0c1698bd453) and open three demo loans. Open [Markets](http://127.0.0.1:5173/demo#markets) without connecting a wallet to inspect outstanding debt, collateral and the latest loan transactions. Loan-to-value and health factor require a fresh Dwelt price and a verified pool.

| Market manifest | Pool creation | Deposits (test ADA) | Demo loans (test ADA) |
|---|---|---|---|
| [tMIN](deployments/preprod-lending.json) | [Bootstrap](https://preprod.cardanoscan.io/transaction/554021850e2bb00acb23f4a3ddcecb1f3a2a04216905aee32fee2a4ed7f73296) | [60](https://preprod.cardanoscan.io/transaction/c136930266ce8eb02d2a37ca2fb976c39cf8242568e13a1066064cc3839f0781) + [60](https://preprod.cardanoscan.io/transaction/9f79f8de5cc73a0e4cc2d6c9eddaa3d8da8b4fd6f6f65f2e182ab796b804be38) + [380](https://preprod.cardanoscan.io/transaction/5650a4d9ca6fae11d0a61436270c4f1d2c8a01e749abe0609cb2ce38d2e8d9c2) | [40](https://preprod.cardanoscan.io/transaction/832d6ed93c1d0fe8cab3bd80c8b58c6540720fdc23e3ce4d4633a803e84154c4) |
| [tUSDM](deployments/preprod-tusdm-lending.json) | [Bootstrap](https://preprod.cardanoscan.io/transaction/8828bbc7e10faeac498ba500c3060fd5910c170ba31fe66c65f1660abfc18cff) | [120](https://preprod.cardanoscan.io/transaction/d3fc65e819f49f1803855ef4496632864ff4fa992fe459fd7ddcce28b5723cbf) + [380](https://preprod.cardanoscan.io/transaction/8faa6c0f79a3bc6981bdea1db82f1ff2f4eea434f354df076938eb6561b242e4) | [25](https://preprod.cardanoscan.io/transaction/5f13e2e40eb1029f1fc49adcb5a199d6d4a79e062d4f76d4225568f4549e8d4c) + [12](https://preprod.cardanoscan.io/transaction/91232427b4624da391bc99db679f490d5f46c004541b386c5a47b28b2a8168af) |

The pools retained 0.385 test ADA in origination fees on these loans. Pool value includes available ADA and outstanding principal. For example, the 40 test ADA loan left 460.2 available in the tMIN pool and raised its value to 500.2.

Read current pool balances without a signing wallet.

```sh
cd off-chain
CARDANO_NETWORK=preprod node dist/cli.js lending-status ../deployments/preprod-lending.json
CARDANO_NETWORK=preprod node dist/cli.js lending-status ../deployments/preprod-tusdm-lending.json
```

The VPS runs an observation keeper, freshness monitor, history worker and separate liquidation keeper per market. The tMIN keeper wallet [received 150 test ADA](https://preprod.cardanoscan.io/transaction/e48f4b2feb7066fe16b4afa797af675cfff70eea807e2ecd9f8d7758f2589648). The tUSDM lending wallet [received 300 test ADA](https://preprod.cardanoscan.io/transaction/d53ddb290a77f66a550b7fbdd657064a6f064a514c1fd7edd64cc461b6831adb), including its initial 120 test ADA deposit. Public deployment checks cover pool creation, supply and borrowing. Collateral changes, repayment, withdrawal, liquidation and lender-loss accounting passed on an isolated Cardano ledger and remain unverified on the public pools. This is an unaudited testnet demonstration with no periodic interest or promised yield.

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

Initialize a lending pool against the native feed, then start the interface.

```sh
just -f off-chain/Justfile cli lending-init native-feed.json lending-pool.json
just frontend
```

Open `/demo`. **Markets** shows shared liquidity, outstanding debt, utilization and the pinned native feed. **Supply** deposits ADA into one shared pool and issues lender share receipts. A lender can withdraw all or part of a receipt when enough pool cash is available. **Borrow** locks the configured collateral token, opens ADA debt and manages existing loans.

The contract sets a 60% borrowing LTV, a 75% liquidation threshold, a 5% liquidation bonus and a 0.5% upfront borrowing fee. A 20 ADA loan pays 19.9 ADA to the borrower and records 20 ADA of debt. The fee stays in the pool. Lender share value includes available cash and outstanding debt. Underwater liquidation writes off unrecovered debt and reduces lender equity.

Repay all or part of a loan, add collateral, or withdraw excess collateral. Repayment and collateral top-ups work without a price. Borrowing, withdrawing collateral and liquidation require a usable native TWAP for the transaction. Anyone can liquidate an eligible loan by repaying the required amount to the shared pool. The borrower receives surplus collateral and their loan-output ADA deposit.

Pool initialization reserves 3 ADA for its state. Each lender receipt and loan locks a separate 2 ADA output deposit, returned when that receipt or loan closes. Network fees are additional. The interface displays these amounts before signing.

```sh
just -f off-chain/Justfile cli lending-status
just -f off-chain/Justfile cli lending-supply 60000000
just -f off-chain/Justfile cli lending-borrow 20000000 3500000000
just -f off-chain/Justfile cli lending-repay 1 5000000
just -f off-chain/Justfile cli lending-top-up 1 10000000
```

Amounts above use lovelace and collateral atomic units. Read the actual IDs from `lending-status` and choose collateral from the active feed's price and decimals. Pass `--manifest <path>` to select a public or local pool manifest. See [the lending rules](spec/lending.md) for accounting and exact rounding.

The test pool applies a 0.3% swap fee and preserves its constant-product invariant. Ledger tests exercise shared borrowing across two lenders, partial and full withdrawals and repayments, collateral changes, stale-price restrictions, signed anchor checks, liquidations and explicit lender losses. On-chain history and the archive record actual published observations.

### Operate the Preprod lending keeper

Use a dedicated Preprod wallet funded with test ADA for loan repayments, transaction fees and a separate ADA-only Plutus collateral output. This service is for testnet funds only. In the private `off-chain/lending/` directory, place the pool manifest at `lending-pool.json` and set `MNEMONIC` and either `DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID` in `.env`. The container's `node` user (UID 1000) needs read access to those files and write access to the directory.

```sh
just build
cd off-chain
docker build -t dwelt-offchain:native .
docker compose --profile lending up -d lending-keeper
docker compose logs -f lending-keeper
```

For tUSDM, use a separate wallet and the [tUSDM market manifest](deployments/preprod-tusdm-lending.json) in `off-chain/tusdm-lending/` with the same private file names. Start it with `docker compose --profile tusdm-lending up -d tusdm-lending`.

Run one keeper per market. Preserve each market's `lending-keeper-pending.json` when replacing the container. It records the signed transaction so the keeper can check or retry the same submission after a restart. The keeper checks for eligible loans every 30 seconds, settles one liquidation at a time and waits while the feed is stale, paused or warming. A `low-funds` status means the wallet needs more test ADA or a usable Plutus collateral output.

## Publish Dwelt's USD reference

`usd-quote` reads USDC/USD trades from Gemini, Bitstamp and Kraken and requires at least two fresh venues to calculate the USDCx redemption-based reference. It works without a wallet or a Cardano provider. `usd-init` publishes the first report. `usd-publish` submits a newer report once, and `usd-keeper` polls for updates. `usd-status` reads the current on-chain report, its source evidence and the oracle identity a market can pin.

```sh
just -f off-chain/Justfile cli usd-quote
just -f off-chain/Justfile cli usd-init
just -f off-chain/Justfile cli usd-keeper
just -f off-chain/Justfile cli usd-status
```

Build the blueprint and use a dedicated, funded publisher wallet with a separate ADA collateral output for transactions. The CLI locks 4 ADA in the publisher state and saves its identity to `off-chain/usd-publisher.json`. Keep that file with the operator configuration. The root `.env` supplies the local devnet endpoint. Public networks use the selected `CARDANO_NETWORK` and a configured chain provider when the local endpoint is blank.

The publisher reports the redemption-based USD value of the exact mainnet USDCx asset. A pool-derived consumer must pin the report identity and an eligible pool containing that exact quote asset on the same network. [Publisher specification](spec/README.md#dwelt-usd-publisher)

## Operate the ADA/USD feed on Preprod

Build Dwelt and use a dedicated publisher wallet funded with Preprod test ADA. The publisher locks 4 test ADA in its report output and needs a separate ADA-only output for collateral, plus funds to pay update fees. Keep the publisher's wallet and state files in a private directory.

```sh
just build-on-chain
just build-off-chain
mkdir -m 700 -p .env.dwelt-preprod
cd .env.dwelt-preprod
```

Create a private `.env` in that directory with `CARDANO_NETWORK=preprod` and the operator wallet's `MNEMONIC`. Set `DEMETER_API_KEY` for the Preprod Demeter port. Leave `CARDANO_PROVIDER` unset for automatic selection. Verify the chain connection and exchanges from the keeper host. [Cardano test ADA faucet](https://docs.cardano.org/cardano-testnet/tools/faucet/) · [Demeter provider](https://demeter.run/docs/blockfrost)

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

Run `just -f off-chain/Justfile cli inspect-preprod` for a read-only check of the public Minswap tADA/tUSDM pool and the historical Charli3 ADA/USD reference. It works without a wallet, deployment or provider key. The date and expiry belong to the reported observation. [Native source rules](spec/README.md#native-oracle-implementation)

The pool-derived ADA/USD setup requires an active pool and a verified conversion report for the exact quote token. The existing Preprod tUSDM pool and the historical Charli3 report do not satisfy those requirements together.

For a native MIN/ADA feed, stop the local devnet so its endpoint no longer takes precedence. Set `CARDANO_NETWORK=preprod` and configure `BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY` server-side. The published feed can be read without operating a keeper. Use a dedicated funded testnet wallet when registering a new feed. [Source configuration](off-chain/preprod-source.json)

```sh
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli feed-read ../deployments/preprod.json
CARDANO_NETWORK=preprod just frontend
```

## Project layout

- `on-chain/` builds the Aiken validators into the generated `blueprint/plutus.json`.
- `off-chain/src/` contains the CLI, oracle, lending transaction builders and tests.
- `off-chain/client/` contains the landing page at `/` and the React demo at `/demo`, with its chart and CIP-30 wallet integration.
- `devnet/` runs Yaci and publishes its connection values to the root `.env`.
- [Protocol specification](dwelt.md)

## What we built and reused

We built Dwelt’s [pool verification](on-chain/lib/source.ak), [oracle validator](on-chain/validators/feed.ak), price history, observation keepers and [lending market](on-chain/validators/lending.ak). The lending demo uses Dwelt’s time-weighted price to value collateral.

- [cardano-init](https://github.com/input-output-hk/cardano-init) generated the [initial project](https://github.com/chigozzdevv/dwelt/tree/f30d37c74c05458fc14b065f65d0b0248246c134). We removed the gift-card example and adapted the build scripts, MeshJS setup and Yaci devnet.
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library) provides the Settings validator and transaction builders for feed parameters, delayed updates and pausing.
- Dwelt uses [Minswap V2’s deployment identifiers and pool data format](dwelt.md#54-poolak-authenticating-a-minswap-shaped-pool) to locate pools and decode their reserves.
- The React frontend uses TradingView Lightweight Charts for price history and Geist fonts from Fontsource.
