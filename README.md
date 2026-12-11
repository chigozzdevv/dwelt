# Dwelt

Dwelt publishes a direct ADA/USD price oracle from timestamped trades on Coinbase, Bitstamp and Kraken. The perpetual market reads Dwelt's confirmed report when it opens, closes or liquidates a position. Traders post margin in ADA and receive payouts in ADA. Dwelt also builds price history from authenticated Cardano DEX pools.

[Trade, LP and Oracle](http://127.0.0.1:5173/demo) run on a local Cardano devnet with live exchange observations. Separate fixture deployments use controlled test prices for repeatable settlement tests.

## Run locally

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
3. On **Oracle**, inspect the settlement mark, the exchange trades in its report, and the independently observed Cardano mainnet pool comparison. The chart loads recent confirmed reports from Cardano and follows subsequent publications.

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

## Preprod

Run `just -f off-chain/Justfile cli inspect-preprod` for a read-only check of the public Minswap tADA/tUSDM pool and the historical Charli3 ADA/USD reference. It works without a wallet, deployment or provider key. The date and expiry belong to the reported observation. [Public source checks](dwelt.md#preprod-ada-price-sources)

The direct ADA/USD market can be initialized on Preprod using its own funded publisher wallet and chain provider. Use the same network for `ada-init`, `deploy-ada` and `ada-keeper`. Stop the local devnet before selecting Preprod so its local endpoint does not take precedence. The separate pool-derived setup requires both an active pool and a verified conversion report for the exact quote token. The existing Preprod tUSDM pool and the historical Charli3 report do not satisfy those requirements together.

For the existing MIN/ADA market configuration, stop the local devnet so its endpoint no longer takes precedence. Set `CARDANO_NETWORK=preprod`, configure `BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY` server-side and use a funded Preprod test wallet for deployment. Start with a separate deployment file or preserve the previous one before switching. [MIN/ADA source configuration](off-chain/preprod-source.json)

```sh
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli deploy preprod-source.json
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli keeper
CARDANO_NETWORK=preprod just frontend
```

## Project layout

- `on-chain/` builds the Aiken validators into the generated `blueprint/plutus.json`.
- `off-chain/src/` contains the CLI, oracle, market transaction builders and tests.
- `off-chain/client/` contains the React demo, chart and CIP-30 wallet integration.
- `devnet/` runs Yaci and publishes its connection values to the root `.env`.
- [Protocol specification](dwelt.md)
