# Working on Dwelt

Dwelt is a Cardano oracle. The Preprod feeds verify Minswap V2 and SundaeSwap V3 reserves on the same network as their validators. The USDCx collateral preview has no lending contract. The lending app is a consumer of those feeds. Start with the [README](README.md) for deployment identities and run commands. [spec/dwelt.md](spec/dwelt.md) is the protocol specification.

## Code map

| Area | Entry points |
| --- | --- |
| Native feed | [Validator](on-chain/validators/feed.ak), [pool checks](on-chain/lib/source.ak), [datum types](on-chain/lib/schema.ak), [price history](on-chain/lib/history.ak), [reader](on-chain/lib/reader.ak) |
| Composite feeds | [Validator](on-chain/validators/composite.ak), [pool formats](on-chain/lib/reserves.ak), [agreement](on-chain/lib/aggregation.ak), [Mesh readers](off-chain/src/reserves.ts), [keeper calculations](off-chain/src/aggregation.ts) |
| Developer integrations | [Aiken reader](lib/dwelt.ak), [SDK](off-chain/src/sdk/index.ts), [feed registry](off-chain/src/sdk/feeds.ts), [API](off-chain/src/feed-api.ts), [server](off-chain/src/api.ts) |
| Feed transactions | [Oracle](off-chain/src/oracle.ts), [Settings](off-chain/src/settings.ts), [native CLI](off-chain/src/native-cli.ts), [keeper](off-chain/src/native-keeper.ts) |
| Lending | [Validator](on-chain/validators/lending.ak), [transaction builder](off-chain/src/lending.ts), [quotes](off-chain/src/lending-quotes.ts), [commands](off-chain/src/lending-cli.ts) |
| History and availability | [Archive](off-chain/src/native-history.ts), [chart](off-chain/src/native-chart.ts), [failover](off-chain/src/feed-failover.ts), [workers](off-chain/scripts) |
| Web | [Landing](off-chain/client/landing.tsx), [feeds](off-chain/client/feed-page.tsx), [lending](off-chain/client/app.tsx), [shared navigation](off-chain/client/header.tsx), [demo API](off-chain/src/demo-api.ts), [web server](off-chain/src/web.ts) |
| Infrastructure | [Build targets](Justfile), [Yaci lifecycle](devnet/scripts/devnet-test.sh), [services](off-chain/compose.yaml), [public deployments](deployments) |

## Component boundaries

- Aiken produces the CIP-57 blueprint at `blueprint/plutus.json`. Generate it with `just build-on-chain`. Use the blueprint for script bytes, names and parameter shapes. Never edit the blueprint or bundled TypeScript by hand.
- Keep each component standalone. Consumers must handle a missing blueprint gracefully. Exchange artifacts through the blueprint and standard environment keys. Avoid direct source imports between components.
- The root Aiken package is the consumer library. Build the validator blueprint from `on-chain/`. Keep the public reader compatible with the protocol datum, asset identities and time bounds. Exercise both archived Preprod datums when changing either reader.
- Keep the browser SDK independent of MeshJS, server credentials and signing. The API checks its registry against the parameterized feed scripts and deployment manifests at startup. Verify current reads, subscriptions, expiry, recovery and history when changing the wire format.
- Each component exposes `build`, `test` and `clean`. Keep aggregate targets finite and any `dev` command local to its component. The root `frontend` target delegates to the web app.
- The devnet owns connection values in the root `.env`. Never hard-code local endpoints or edit them by hand. An active `INDEXER_URL` takes precedence. Blank values let consumers use their configured public provider.
- Keep `input-output-hk/contracts-library-aiken` and `@contracts-library/meshjs` pinned and upgrade them together. The latter provides the precompiled Settings validator. Both are pre-release and unaudited.

## Protocol changes

Read the relevant section of [spec/dwelt.md](spec/dwelt.md) before changing validators or transaction builders. Flag any disagreement with the implementation. Update the specification and tests alongside intentional changes.

- **Identity.** A validator change can change its address and policy ID. Preserve existing deployment identities and check the parameterized scripts against the [contract index](README.md#preprod-contracts). Re-registering creates a different feed. A market pins the exact feed policy, token name and collateral.
- **Pricing.** Mirror Aiken arithmetic in TypeScript using integers. The native scale is `10^12` quote atoms per base atom. tMIN has zero decimals, tUSDM and ADA have six. Test both directions of asset ordering, low depth, isolated spikes, warm-up, expiry and recovery.
- **Composite feeds.** Check all configured references in order. Mirror reserve accounting, activity thresholds, expiry coverage and quorum in Aiken and TypeScript. Keep the price and activity outputs paired. Exercise suspension and repayment on the local ledger.
- **Lending.** Check the full validity interval, share rounding, output deposits and failed liquidation recovery. A stale feed must block borrowing, removing collateral and liquidation while leaving repayment and collateral additions available.
- **Data sources.** Keep native observations, signed reports and read-only mainnet pool views separate. Preserve history gaps. Scope cached readings and positions to the selected network and identity. Never treat a cached price as authorization to sign.
- **Interface.** Keep the shared header consistent across `/`, `/feeds` and `/demo`. Verify both markets, deep links, wallet-free previews, loading, refresh failures and small screens. Use kebab-case for new filenames with at most two hyphens.

## Local verification

Run from the repository root.

| Task | Command |
| --- | --- |
| Build contracts, SDK and web client | `just build` |
| Run Aiken tests | `just test-on-chain` |
| Test the standalone reader | `just test-reader` |
| Package the TypeScript SDK | `just -f off-chain/Justfile sdk` |
| Start the read-only Preprod API | `just -f off-chain/Justfile api` |
| Run TypeScript tests | `just test-off-chain` |
| Run the local ledger suite | `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` |
| Run all tests with a required devnet | `CARDANO_INIT_REQUIRE_DEVNET=1 just test` |
| Start the frontend | `just frontend` |
| List component targets | `just -f off-chain/Justfile --list` |

Use [Yaci DevKit](https://devkit.yaci.xyz/getting-started/npm) 0.12.0. Without `CARDANO_INIT_REQUIRE_DEVNET=1` the runner can skip missing devnet tooling. Check the integration test results before reporting full coverage. The runner checks for an existing node and busy ports, starts a temporary ledger and tears it down on exit.

For a persistent local session, set `DEVNET_MNEMONIC` in `off-chain/.env.local` to a dedicated local wallet. Run `just -f devnet/Justfile dev`. In a second terminal, run `just -f off-chain/Justfile cli feed-register fixture` and then `just -f off-chain/Justfile cli feed-keeper`. Use another terminal for `just -f off-chain/Justfile cli lending-init native-feed.json lending-pool.json` and `just frontend`. Stop the local processes before returning to Preprod.

## Credentials and operations

Keep provider credentials and signing material server-side in ignored files. The public frontend requires no server wallet. Demeter is the default Preprod provider when configured. Direct Blockfrost and Koios are alternatives. Never commit wallet material, signed transaction journals or private deployment state.

Keep one persistent state directory per keeper. Check pending transactions and their chain status before retrying. Use read-only tools for diagnosis. [Operating a feed](spec/dwelt.md#operating-a-feed) covers registration, pause proposals, reference scripts and backfill.

For Cardano-specific work, consult the relevant [cardano-dev-skills](https://github.com/cardano-foundation/cardano-dev-skills) guide. Use `write-validator` or `review-contract` for Aiken, `build-transaction` or `debug-transaction` for MeshJS, `connect-wallet` for CIP-30, `query-chain` for chain reads and `setup-devnet` for Yaci.
