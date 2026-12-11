import { existsSync } from "node:fs";
import { config as dotenv } from "dotenv";
import { guard, mConStr0, MeshWallet, output, referenceInput, spend, TxBuilder, validity, YaciProvider } from "@meshsdk/core";
import { expect, it } from "vitest";
import { fxReportStatus, readFxOracle } from "./fx.js";
import { hasBundledBlueprint, scriptFromBlueprint } from "./blueprint.js";
import { activeSigner, chainTime, resolveDevnetNetwork, validityAtTip } from "./ledger.js";
import { submitConfirmed, topupOnDevnet, waitUntil } from "./node.js";
import { DweltOracle, registerNativeFeed } from "./oracle.js";
import { PRICE_SCALE } from "./pool.js";
import { buildMarketPublication, createMarketPublisher, findMarketPublisher, marketPublisherOracle, type MarketQuote } from "./pool-publisher.js";
import { NIGHT_ADA_POOL } from "./pool-source.js";
import { FIXTURE_PARAMS, launchSettings, ProtocolSettings } from "./settings.js";
import { bootstrapTestPool, swapTestPool } from "./test-pool.js";
import { buildUsdPublication, createPublisher, publisherOracle, readPublisherEvidence } from "./usd-publisher.js";
import type { LiveUsdQuote } from "./usd-source.js";

if (existsSync("../.env")) dotenv({ path: "../.env", override: false });
const indexer = process.env.INDEXER_URL?.trim();
const admin = process.env.YACI_ADMIN_URL?.trim();
const strict = Boolean(process.env.CARDANO_INIT_REQUIRE_DEVNET);
const canRun = Boolean(indexer && admin && hasBundledBlueprint());

if (strict && !canRun) {
  it("has an indexer, faucet and the bundled on-chain blueprint", () => {
    throw new Error("The integration suite requires INDEXER_URL, YACI_ADMIN_URL, and `just build-on-chain`.");
  });
}

async function fundedWallet(provider: YaciProvider, amount: string) {
  const wallet = new MeshWallet({
    networkId: 0, fetcher: provider, submitter: provider,
    key: { type: "mnemonic", words: MeshWallet.brew() },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10");
  await topupOnDevnet(provider, address, amount);
  return wallet;
}

it.runIf(canRun)("checks native oracle robustness against real test pool swaps and signed reports", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const owner = await fundedWallet(provider, "2000");
  const trader = await fundedWallet(provider, "1000");
  const network = await resolveDevnetNetwork(provider);
  const input = { provider, network, wallet: owner };
  const traderInput = { ...input, wallet: trader };
  const params = { ...FIXTURE_PARAMS, maxMoveBpsPerMin: 300 };
  const config = { windowMs: 28_000, maxStalenessMs: 62_000, warmup: params.warmup };
  const settings = await launchSettings({ ...input, params, applyDelay: 3_000 });
  await submitConfirmed(provider, settings.built, "settings");
  const pool = await bootstrapTestPool(input, { ada: 1_000_000_000n, token: 1_000_000_000n });
  await submitConfirmed(provider, pool.built, "pool");
  const native = await registerNativeFeed(input, {
    ...config, settings: settings.deployment, source: pool.source,
    poolAddress: pool.poolAddress, baseSymbol: "tDWLT", baseDecimals: 6, quoteSymbol: "ADA", quoteDecimals: 6,
  });
  await submitConfirmed(provider, native.built, "feed");
  const oracle = new DweltOracle({ ...traderInput, deployment: native.deployment });
  async function observe() {
    const { datum } = await oracle.current();
    await waitUntil(provider, Number(datum.lastObservationUpperMs) + params.minGapMs);
    await submitConfirmed(provider, await oracle.observe(), "feed");
    return (await oracle.current()).datum;
  }

  expect((await oracle.read()).status).toBe("warming");
  console.log("Waiting for the native feed's initial averaging window");
  let initial = await oracle.read();
  for (let observations = 0; initial.status === "warming" && observations < 10; observations++) {
    await observe();
    initial = await oracle.read();
  }
  expect(initial.status).toBe("live");
  expect(initial.nativeReading?.twap).toBe(PRICE_SCALE);
  expect(initial.nativeReading?.depth).toBe(1_000_000_000n);
  const anchorBuilder = new TxBuilder(traderInput);
  const reporter = await activeSigner(anchorBuilder, trader);
  const anchor = scriptFromBlueprint("test_anchor.spend", [
    reporter.key, oracle.policyId, native.deployment.feedName, config.windowMs, config.maxStalenessMs, config.warmup,
  ]);
  const anchorAddress = anchorBuilder.scriptAddress(anchor);
  const anchorHash = await submitConfirmed(provider, await anchorBuilder.build([
    output({ label: "anchor", address: anchorAddress, value: { lovelace: 3_000_000n },
      datum: { type: "inline", data: mConStr0([]) } }),
  ], { payer: trader }), "anchor");
  const challenge = (await provider.fetchAddressUTxOs(anchorAddress)).find(utxo => utxo.input.txHash === anchorHash);
  if (!challenge) throw new Error("The local anchor challenge was not indexed.");

  const spike = await swapTestPool(traderInput, pool.deployment, "ada", 250_000_000n);
  await submitConfirmed(provider, spike.built, "pool");
  const spiked = await observe();
  expect(spiked.pendingPrice).toBeGreaterThan(PRICE_SCALE * 15n / 10n);
  expect(spiked.price).toBe(PRICE_SCALE);
  expect((await oracle.read()).nativeReading?.twap).toBe(PRICE_SCALE);
  const { utxo: feed } = await oracle.current();
  const range = await validityAtTip(traderInput, 20_000);
  const report = (price: bigint) => anchorBuilder.build([
    guard.pubKey({ keyHash: reporter.key }),
    referenceInput({ utxo: feed }),
    validity({ from: range.from, until: range.until }),
    spend.plutus({ utxo: challenge, script: anchor,
      redeemer: { data: mConStr0([price, range.from]) } }),
  ], { payer: trader });
  await expect(report(spiked.pendingPrice)).rejects.toThrow(/script evaluation failed/);
  const acceptedReportHash = await submitConfirmed(provider, await report(PRICE_SCALE));
  console.log("Native anchor declined the outlier and confirmed the in-band report", acceptedReportHash);

  const unwind = await swapTestPool(traderInput, pool.deployment, "token", spike.amountOut);
  expect(unwind.amountOut).toBeLessThan(250_000_000n);
  await submitConfirmed(provider, unwind.built, "pool");
  const reverted = await observe();
  expect(reverted.pendingPrice).toBeLessThan(PRICE_SCALE * 101n / 100n);
  expect(reverted.price).toBeLessThan(PRICE_SCALE * 101n / 100n);

  const sustained = await swapTestPool(traderInput, pool.deployment, "ada", 250_000_000n);
  await submitConfirmed(provider, sustained.built, "pool");
  const first = await observe();
  const second = await observe();
  expect(second.price).toBeGreaterThan(first.price);
  expect(second.price).toBeLessThan(second.pendingPrice);
  const elapsed = second.lastObservationMs - first.lastObservationMs;
  const maxMove = BigInt(params.maxMoveBpsPerMin) * first.price * elapsed / 600_000_000n;
  expect(second.price - first.price).toBeLessThanOrEqual(maxMove);

  const governance = new ProtocolSettings({ ...input, deployment: settings.deployment });
  async function apply(paused: boolean) {
    const proposal = await governance.propose({ ...params, paused }, 15_000);
    await submitConfirmed(provider, proposal.built, "settings");
    await waitUntil(provider, proposal.applyAfter);
    await submitConfirmed(provider, await governance.apply(), "settings");
  }
  await apply(true);
  expect((await oracle.read()).status).toBe("paused");
  await expect(oracle.observe()).rejects.toThrow(/paused/);
  await apply(false);
  const resumed = await observe();
  expect(resumed.lastObservationMs).toBeGreaterThan(second.lastObservationMs);
  expect(resumed.price).toBeGreaterThan(second.price);
  await waitUntil(provider, Number(resumed.lastObservationMs) + config.maxStalenessMs + 1_000);
  expect((await oracle.read()).status).toBe("stale");
  await expect(oracle.tradingPrice()).rejects.toThrow();
}, 360_000);

it.runIf(canRun)("mints and updates an authenticated NIGHT/ADA report on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const wallet = await fundedWallet(provider, "200");
  const network = await resolveDevnetNetwork(provider);
  const input = { network, provider, wallet };
  const deployment = await createMarketPublisher(input, "NIGHT/ADA");
  const oracle = marketPublisherOracle(deployment, network);
  const price = PRICE_SCALE * 2n / 5n;

  function quote(observedAtMs: bigint): MarketQuote {
    const start = observedAtMs - 900_000n;
    const points = [start, start + 450_000n, observedAtMs].map((time, index) => {
      const baseReserve = BigInt(index + 1) * 1_000_000_000_000n;
      return {
        txHash: time.toString(16).padStart(64, "0"), outputIndex: 0, observedAtMs: time,
        baseReserve, quoteReserve: baseReserve * 2n / 5n,
      };
    });
    return {
      report: { price, observedAtMs, expiresAtMs: observedAtMs + BigInt(oracle.maxAgeMs) },
      evidence: { pool: {
        identity: { script: NIGHT_ADA_POOL.poolScriptHash, policy: NIGHT_ADA_POOL.authPolicy, name: NIGHT_ADA_POOL.lpName },
        price, observedAtMs, windowStartMs: start, windowEndMs: observedAtMs, points,
      } },
      sourceValidFromMs: observedAtMs,
    };
  }

  const first = quote(BigInt(await chainTime(provider)) - 1_000n);
  const mint = await submitConfirmed(provider, await buildMarketPublication(input, deployment, first), "market");
  const current = await findMarketPublisher(provider, oracle);
  if (!current) throw new Error("The authenticated NIGHT/ADA report was not indexed.");
  expect(current.utxo.input.txHash).toBe(mint);
  expect(current.report).toEqual(first.report);
  expect(current.evidence).toEqual(first.evidence);
  await expect(buildMarketPublication(input, deployment, first, current)).rejects.toThrow(/no newer observation/);

  const next = quote(BigInt(await chainTime(provider)) - 1_000n);
  const update = await submitConfirmed(provider, await buildMarketPublication(input, deployment, next, current), "market");
  const latest = await findMarketPublisher(provider, oracle);
  expect(latest?.utxo.input.txHash).toBe(update);
  expect(latest?.utxo.output.amount).toEqual(current.utxo.output.amount);
  expect(latest?.report).toEqual(next.report);
}, 180_000);

it.runIf(canRun)("publishes, expires and renews Dwelt's USD reference on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const wallet = await fundedWallet(provider, "200");
  const network = await resolveDevnetNetwork(provider);
  const input = { provider, wallet, network };
  const deployment = await createPublisher(input);
  const oracle = publisherOracle(deployment, network);

  function quote(time: bigint, usdMicros: bigint): LiveUsdQuote {
    return {
      report: { stableUsdMicros: usdMicros, observedAtMs: time, expiresAtMs: time + 25_000n },
      observations: [{ venue: "gemini", pair: "USDC/USD", tradeId: time.toString(), observedAtMs: time, usdMicros },
        { venue: "bitstamp", pair: "USDC/USD", tradeId: time.toString(), observedAtMs: time + 1n, usdMicros }],
    };
  }

  const first = quote(BigInt(await chainTime(provider)) - 1_000n, 999_850n);
  const mint = await submitConfirmed(provider, await buildUsdPublication(input, deployment, first), "fx");
  const initial = await readFxOracle(provider, oracle);
  expect(initial.utxo.input.txHash).toBe(mint);
  expect(initial.report).toEqual(first.report);
  expect(readPublisherEvidence(initial)).toEqual(first.observations);
  await expect(buildUsdPublication(input, deployment, first, initial)).rejects.toThrow(/no newer observation/);
  await waitUntil(provider, Number(first.report.expiresAtMs) + 1_000);
  expect(fxReportStatus(initial.report, oracle.maxAgeMs, BigInt(await chainTime(provider)))).toBe("expired");

  const second = quote(BigInt(await chainTime(provider)) - 1_000n, 991_020n);
  const update = await submitConfirmed(provider, await buildUsdPublication(input, deployment, second, initial), "fx");
  const latest = await readFxOracle(provider, oracle);
  expect(latest.utxo.input.txHash).toBe(update);
  expect(latest.utxo.output.amount).toEqual(initial.utxo.output.amount);
  expect(latest.report).toEqual(second.report);
  expect(readPublisherEvidence(latest)).toEqual(second.observations);
}, 180_000);

