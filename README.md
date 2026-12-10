# Dwelt

Cardano price history from authenticated DEX pools powers an isolated demo perpetual market. Visit `/demo` for Trade, LP, and Oracle. Each LP funds an isolated offer. A trader uses one offer to open a long or short, adds ADA margin, and settles against a fresh Dwelt price.

The local market is tDWLT/ADA. The Preprod configuration targets MIN/ADA. A position worth 50 ADA at entry with 10 ADA of margin has 5× effective leverage. One LP offer must cover the entire 50 ADA. The contract has no maximum leverage ratio, funding payments, or automatic liquidation.

## Run locally

Install [just](https://just.systems), [Aiken v1.1.24](https://aiken-lang.org/installation-instructions), Node.js 22.12+ with npm, and [Yaci DevKit 0.12.0](https://devkit.yaci.xyz/getting-started/npm).

```sh
just build
CARDANO_INIT_REQUIRE_DEVNET=1 just test
```

For an interactive local chain, start it in a separate terminal:

```sh
just -f devnet/Justfile dev
```

Copy `off-chain/.env.example` to `off-chain/.env.local` and set `MNEMONIC` to a fresh test wallet. Use a wallet on that same test network when connecting the UI. The fixture deployer funds its local signer through the Yaci faucet.

```sh
just -f off-chain/Justfile cli deploy-fixture
just -f off-chain/Justfile cli keeper
```

Run `just frontend` in another terminal and open the printed URL at `/demo`. Let the keeper publish until the Oracle page shows a live mark. Use a dedicated keeper wallet and separate funded test wallets for an LP and a trader so publishing and trading can select wallet inputs independently. On LP, add an offer. On Trade, enter a size and margin and open or close the position. Oracle shows Dwelt's mark, the pool spot, and the last observation.

`off-chain/deployment.json` describes the active market. Save a copy if you need the references when switching networks or replacing the market, then move it out of the way before redeploying. The keeper and UI use the same local deployment file.

## Preprod

Set `CARDANO_NETWORK=preprod` for both CLI and frontend. Configure `DEMETER_API_KEY` in `off-chain/.env.local` and a funded Preprod test wallet for deployment. The frontend server also accepts `BLOCKFROST_PROJECT_ID` and keeps the provider key server-side. Stop the local devnet before selecting Preprod.

The checked-in [Preprod source](off-chain/preprod-source.json) pins a verified Minswap V2 MIN/ADA pool. Its test MIN size is displayed in raw units. Recheck that the pool is unspent and sufficiently deep before deploying the market. [Observed pool output](https://preprod.cardanoscan.io/transaction/07d1f9edd377a4a8fe300b9b5cc1edaa8cae3437376e4d0d797f095a380a7c7f)

```sh
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli deploy preprod-source.json
CARDANO_NETWORK=preprod just -f off-chain/Justfile cli keeper
CARDANO_NETWORK=preprod just frontend
```

Use the `status` recipe to print the deployed feed and perp addresses. Keep those, the feed policy and NFT, and the market config with the deployment record.

### Check ADA price sources

Run `just -f off-chain/Justfile cli inspect-preprod` for a read-only check against public Preprod. It works without a wallet, deployment, or API key. The report shows the Minswap tADA/tUSDM spot and the confirmation time of its pool output, plus the last published Charli3 ADA/USD quote and its validity status. An expired quote remains visible with its expiry. A failed lookup reports an error for that source and sets a nonzero exit code. See the [source observations](dwelt.md#preprod-ada-price-sources).

## Project layout

- `on-chain/` builds the Aiken validators into `blueprint/plutus.json`.
- `off-chain/` contains the CLI, keeper, MeshJS wallet and transaction builders, and the React app in `client/`.
- `devnet/` runs Yaci and publishes its connection values to the root `.env`.
- [Protocol rules and limits](dwelt.md)

A stale feed blocks entry and settlement. Traders can add margin. Only the trader can close a position, so its LP reserve stays locked until a valid close. This testnet demonstration uses funded, capped payouts and an isolated reserve per position.
