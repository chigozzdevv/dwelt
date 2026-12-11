# Devnet — Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end — no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | Start a throwaway devnet, verify the indexer and its latest block, then shut it down. If `yaci-devkit` is missing, the test reports a skip. Set `CARDANO_INIT_REQUIRE_DEVNET=1` to require a live run. |
| `just dev` | Start a foreground devnet and publish its connection details to `../.env` once it is ready. Press Ctrl-C to stop the devnet and clear the published endpoints. |
| `just clean` | Clear stale endpoints published by this devnet after it stops. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing and the faucet can fund an address → run
`integration.test.mjs` → shut down). From the repository root, `just test-integration`
also runs the oracle and lending transaction suite against the same temporary devnet.
The runner refuses to start while the default ports or another Yaci process are
in use. It keeps its chain data and downloaded components in `.yaci-runtime/`
unless `YACI_CLI_HOME` is set. If the launcher was killed and left an empty `.yaci-devnet.lock` directory,
remove that directory once its processes have stopped.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

The off-chain toolkit selects its local provider when it finds `INDEXER_URL`.
With a blank or absent `INDEXER_URL`, it uses Demeter's Blockfrost-compatible
API and requires a Demeter key.

## Installing Yaci DevKit

The recipes use Node.js 22+ and the npm-distributed CLI. The devnet smoke test
is dependency-free once those tools are installed.

```bash
npm install -g @bloxbean/yaci-devkit@0.12.0
```

See the [DevKit docs](https://devkit.yaci.xyz/getting-started/npm) for platform
requirements and first-run downloads.

## Funding test wallets

Fund a wallet through the admin endpoint at `YACI_ADMIN_URL`.
In MeshJS, `await provider.addressTopup(address, "1000")` funds 1,000 ADA.

## Extending the test

`integration.test.mjs` checks that the indexer serves a well-formed latest block
and loads `blueprint/plutus.json` when it is available. The lending lifecycle
test is maintained in `off-chain/`.
