import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, outRef } from "./ledger.js";
import { DweltMarket, type Side } from "./market.js";
import {
  connectMarket, createProvider, createWalletFromEnv, DEPLOYMENT_FILE, loadDeployment, loadEnv,
  providerError, resolveNetwork, saveDeployment, submitConfirmed, topupOnDevnet, waitUntil,
} from "./node.js";
import { type FeedConfig, fixtureMarketConfig, type MarketConfig, type MarketDeployment, registerFeed } from "./oracle.js";
import { ADA, bootstrapFixture, invertPoolSource, poolSample, readPool, sameAsset, setFixtureReserves } from "./pool.js";
import { bootstrapFixtureFx, findFxOracle, fxReportStatus, updateFixtureFx, validateFxOracle, verifyStableDecimals } from "./fx.js";
import { inspectPreprod } from "./preprod.js";
import { DEFAULT_PARAMS, FIXTURE_PARAMS, launchSettings, ProtocolSettings, readSettings } from "./settings.js";
import { buildUsdPublication, createPublisher, publisherOracle, readPublisherEvidence, USD_REFERENCE_ASSET, type UsdPublisher } from "./usd-publisher.js";
import { readLiveUsdQuote } from "./usd-source.js";

const decimal = (n: unknown) => typeof n === "bigint" ? n.toString() : n;
function show(value: unknown): void {
  console.log(JSON.stringify(value, (_key, v: unknown) => decimal(v), 2));
}

function environment(requireWallet = true, allowMainnet = false) {
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled. Run `just build-on-chain` first.");
  const result = loadEnv(undefined, requireWallet);
  if (!result.ok) throw new Error(`Missing configuration: ${result.missing.join(", ")}. See off-chain/.env.example.`);
  if (!allowMainnet && result.env.network === "mainnet" && result.env.provider.kind !== "yaci") {
    throw new Error("Use Preprod, Preview, or the local devnet for the demo.");
  }
  return result.env;
}

const USD_PUBLISHER_FILE = "usd-publisher.json";
const USD_REFERENCE = "USDCx redemption in USDC";

async function runUsdPublisher(command: "usd-init" | "usd-publish" | "usd-keeper" | "usd-status") {
  const saved = existsSync(USD_PUBLISHER_FILE);
  if (!saved && command !== "usd-init") throw new Error("Initialize the USD publisher with usd-init first.");
  const env = environment(command !== "usd-status", true);
  const client = command === "usd-status"
    ? { provider: createProvider(env.provider), wallet: undefined }
    : await createWalletFromEnv(env);
  const input = { ...client, network: await resolveNetwork(env, client.provider) };
  const { provider } = input;
  const deployment = saved
    ? JSON.parse(readFileSync(USD_PUBLISHER_FILE, "utf8")) as UsdPublisher
    : await createPublisher(input);
  const oracle = publisherOracle(deployment, input.network);

  async function tick() {
    const current = await findFxOracle(provider, oracle);
    if (command === "usd-status" || (command === "usd-init" && current)) {
      const status = current
        ? fxReportStatus(current.report, oracle.maxAgeMs, BigInt(await chainTime(provider))) : "missing";
      return {
        network: deployment.network, oracle, reference: USD_REFERENCE, status,
        ...current && { output: outRef(current.utxo), report: current.report, observations: readPublisherEvidence(current) },
      };
    }
    if (!current && command !== "usd-init") throw new Error("The publisher output is missing. Run usd-init to recover initialization.");
    const quote = await readLiveUsdQuote({ maxAgeMs: oracle.maxAgeMs });
    if (current && current.report.observedAtMs >= quote.report.observedAtMs) {
      return { oracle, output: outRef(current.utxo), updated: false, report: current.report };
    }
    const observed = Math.max(...quote.observations.map((trade) => Number(trade.observedAtMs)));
    const expiry = Number(quote.report.expiresAtMs);
    await waitUntil(provider, observed, Math.max(0, Math.min(60_000, expiry - Date.now())));
    const built = await buildUsdPublication(input, deployment, quote, current);
    if (!saved) {
      writeFileSync(USD_PUBLISHER_FILE, `${JSON.stringify(deployment, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    }
    const txHash = await submitConfirmed(provider, built, "fx");
    return { network: deployment.network, oracle, reference: USD_REFERENCE, txHash, updated: true, ...quote };
  }

  if (command !== "usd-keeper") {
    show(await tick());
    return;
  }
  for (;;) {
    try {
      const result = await tick();
      if ("txHash" in result) show(result);
    } catch (error) {
      console.error(providerError(error));
    }
    await sleep(15_000);
  }
}

function deployment() {
  const active = loadDeployment();
  if (!active) throw new Error(`No ${DEPLOYMENT_FILE}. Deploy with deploy-fixture or deploy first.`);
  return active;
}

type SourceConfig = Omit<FeedConfig, "settings"> & MarketConfig & {
  baseSymbol: string;
  baseDecimals: number;
  applyDelay?: number;
  usd?: MarketDeployment["usd"];
};

async function deploy(mode: "fixture" | "dex", sourcePath?: string) {
  if (mode === "fixture" && sourcePath) throw new Error("Usage: deploy-fixture");
  if (loadDeployment()) throw new Error(`${DEPLOYMENT_FILE} already exists. Keep a copy before deploying another market.`);
  const env = environment();
  if (mode === "fixture" && (env.provider.kind !== "yaci" || !env.provider.adminUrl)) {
    throw new Error("Fixture deployment needs a running local devnet with a faucet.");
  }
  if (mode === "dex" && !sourcePath) throw new Error("Usage: deploy <path-to-source-config.json>");
  const manifest: SourceConfig | undefined = sourcePath
    ? JSON.parse(readFileSync(sourcePath, "utf8")) as SourceConfig
    : undefined;
  if (manifest && (!manifest.poolAddress || !manifest.source || !manifest.baseSymbol ||
    !Number.isSafeInteger(manifest.baseDecimals) || manifest.baseDecimals < 0 || manifest.baseDecimals > 30 ||
    ![manifest.windowMs, manifest.maxStalenessMs, manifest.warmup].every((n) => Number.isSafeInteger(n) && n > 0) ||
    manifest.warmup > 36)) {
    throw new Error("The market needs a pool identity, base asset, price window and freshness limits.");
  }
  if (manifest?.usd) {
    const { usd, source } = manifest;
    if (!sameAsset(source.base, ADA) || !source.quote.policyId || manifest.baseDecimals !== 6 ||
      manifest.baseSymbol !== "ADA" || usd.fixtureFx || !usd.fx?.stableAsset || !sameAsset(usd.fx.stableAsset, source.quote) ||
      ![usd.maxLeverage, usd.maintenanceBps, usd.outageMs, usd.fx.maxAgeMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      usd.maintenanceBps * usd.maxLeverage >= 10_000 ||
      usd.outageMs <= Math.max(manifest.maxStalenessMs, usd.fx.maxAgeMs)) {
      throw new Error("Invalid ADA/USD source identity, risk limits or recovery interval.");
    }
  } else if (manifest && !sameAsset(manifest.source.quote, ADA)) {
    throw new Error("A legacy market requires ADA as its quote asset.");
  }
  const { wallet, provider } = await createWalletFromEnv(env);
  if (mode === "fixture") {
    const address = await wallet.getChangeAddress();
    await topupOnDevnet(provider, address, "10");
    await topupOnDevnet(provider, address, "10000");
    await topupOnDevnet(provider, address, "10000");
  }
  const network = await resolveNetwork(env, provider);
  const input = { wallet, provider, network };
  if (manifest) {
    const pool = await readPool(provider, manifest.poolAddress, manifest.source);
    if (poolSample(pool, manifest.source).depth < BigInt(DEFAULT_PARAMS.minDepth)) {
      throw new Error("The selected pool falls below the public feed's minimum depth.");
    }
    if (manifest.usd) {
      const { fx } = manifest.usd;
      const [{ report }] = await Promise.all([
        validateFxOracle(input, fx, manifest.source.quote),
        verifyStableDecimals(provider, manifest.source.quote),
      ]);
      const time = BigInt(await chainTime(provider));
      const status = fxReportStatus(report, fx.maxAgeMs, time, time + BigInt(DEFAULT_PARAMS.maxWidthMs));
      if (status !== "live") throw new Error(`The stable/USD source is ${status}. Deployment requires a fresh observation.`);
    }
  }
  const { built, deployment: settings } = await launchSettings({
    ...input, params: mode === "fixture" ? FIXTURE_PARAMS : DEFAULT_PARAMS,
    applyDelay: mode === "fixture" ? 0 : manifest?.applyDelay ?? 3_600_000,
  });
  console.log(`Settings transaction ${built.txHash}`);
  await submitConfirmed(provider, built, "settings");

  const fixture = mode === "fixture" ? await bootstrapFixture(input, 500_000_000n, 1_000_000_000n) : undefined;
  if (fixture) {
    console.log(`Fixture pool transaction ${fixture.built.txHash}`);
    await submitConfirmed(provider, fixture.built, "pool");
  }
  const source = fixture ? invertPoolSource(fixture.source) : manifest!.source;
  const poolAddress = fixture?.poolAddress ?? manifest!.poolAddress;
  let usd = manifest?.usd;
  if (fixture) {
    const fx = await bootstrapFixtureFx(input, { stableAsset: source.quote, priceMicros: 980_000n });
    await submitConfirmed(provider, fx.built, "fx");
    usd = { fx: { ...fx.oracle, maxAgeMs: 120_000 }, stableSymbol: "tDWLT", fixtureFx: fx.fixture,
      maxLeverage: 10, maintenanceBps: 500, outageMs: 900_000 };
  }
  const { built: registration, feedName } = await registerFeed(input, { settings, source, poolAddress, tracked: !!usd });
  const market: MarketDeployment = {
    settings, source, poolAddress, feedName,
    ...fixtureMarketConfig(),
    ...(manifest && { windowMs: manifest.windowMs, maxStalenessMs: manifest.maxStalenessMs, warmup: manifest.warmup }),
    baseSymbol: manifest?.baseSymbol ?? "ADA", baseDecimals: manifest?.baseDecimals ?? 6,
    ...(usd && { usd }),
    ...(fixture && { fixture: fixture.fixture }),
  };
  await submitConfirmed(provider, registration, "feed");
  saveDeployment(market);
  console.log(`Feed registration ${registration.txHash}. Saved ${DEPLOYMENT_FILE}.`);
}

function quantity(value: string | undefined, label: string): bigint {
  if (!value || !/^\d+$/.test(value) || BigInt(value) <= 0n) throw new Error(`${label} must be a positive whole number.`);
  return BigInt(value);
}

async function main() {
  const [command = "status", ...args] = process.argv.slice(2);
  if (command === "usd-quote") {
    show({ asset: USD_REFERENCE_ASSET, reference: USD_REFERENCE, ...await readLiveUsdQuote() });
    return;
  }
  if (command === "usd-init" || command === "usd-publish" || command === "usd-keeper" || command === "usd-status") {
    await runUsdPublisher(command);
    return;
  }
  if (command === "inspect-preprod") {
    const report = await inspectPreprod();
    show(report);
    if (!report.lookupsComplete) process.exitCode = 1;
    return;
  }
  if (command === "deploy-fixture" || command === "deploy") {
    await deploy(command === "deploy-fixture" ? "fixture" : "dex", args[0]);
    return;
  }
  if (command === "status" && (!hasBundledBlueprint() || !loadDeployment())) {
    console.log(!hasBundledBlueprint() ? "No blueprint bundled. Run `just build-on-chain` first."
      : `No market deployment saved. See deploy-fixture or deploy.`);
    return;
  }
  const config = deployment();
  if (command === "price-proof" || command === "status" || command === "list") {
    const env = environment(false);
    const provider = createProvider(env.provider);
    const market = new DweltMarket({ provider, network: await resolveNetwork(env, provider), deployment: config });
    if (command === "price-proof") show(await market.oracle.priceProof());
    else if (command === "status") show({ market: market.address, feed: market.oracle.address, ...await market.readPrice() });
    else show({ offers: await market.listOffers(), positions: await market.listPositions() });
    return;
  }
  const env = environment();
  const context = await connectMarket(env, config);
  const { market, provider } = context;
  const offer = async (id: string) => {
    const result = (await market.listOffers()).find((value) => outRef(value.utxo) === id);
    if (!result) throw new Error(`Open LP offer ${id} was not found.`);
    return result;
  };
  const position = async (id: string) => {
    const result = (await market.listPositions()).find((value) => outRef(value.utxo) === id);
    if (!result) throw new Error(`Open position ${id} was not found.`);
    return result;
  };
  switch (command) {
    case "observe":
      console.log(await submitConfirmed(provider, await market.observe(), "feed"));
      return;
    case "keeper":
    case "fixture-keeper": {
      const simulate = command === "fixture-keeper";
      if (simulate && (env.provider.kind !== "yaci" || !config.fixture || !config.usd?.fixtureFx)) {
        throw new Error("The fixture keeper requires a local ADA/USD simulation.");
      }
      const stableReserves = [505n, 516n, 527n, 512n, 501n, 492n];
      const maxValidityMs = simulate ? Math.floor(config.windowMs / 2) : undefined;
      let step = 0;
      for (;;) {
        try {
          const [{ datum }, settings] = await Promise.all([
            market.oracle.current(), readSettings(provider, market.oracle.settings),
          ]);
          if (settings.params.paused) {
            await sleep(5_000);
            continue;
          }
          if (simulate && config.fixture && config.usd?.fixtureFx) {
            const stableReserve = stableReserves[step % stableReserves.length] * 1_000_000n;
            await submitConfirmed(provider, await setFixtureReserves(context, config.fixture, config.source,
              config.poolAddress, 1_000_000_000n, stableReserve), "pool");
            await submitConfirmed(provider, await updateFixtureFx(context, config.usd.fixtureFx, 980_000n), "fx");
            step++;
          }
          await waitUntil(provider, Number(datum.lastObservationUpperMs) + settings.params.minGapMs);
          console.log(`Published ${await submitConfirmed(provider, await market.oracle.observe(maxValidityMs), "feed")}`);
        } catch (error) {
          console.error(providerError(error));
          await sleep(5_000);
        }
      }
    }
    case "offer":
      console.log(await submitConfirmed(provider, await market.createOffer(quantity(args[0], "Reserve")), "offer"));
      return;
    case "withdraw":
      console.log(await submitConfirmed(provider, await market.withdrawOffer(await offer(args[0]))));
      return;
    case "open":
      console.log(await submitConfirmed(provider, await market.openPosition(await offer(args[0]), {
        side: args[1] as Side, size: quantity(args[2], "Size"), margin: quantity(args[3], "Margin"),
      }), "position"));
      return;
    case "margin":
      console.log(await submitConfirmed(provider, await market.addMargin(await position(args[0]), quantity(args[1], "Amount")), "position"));
      return;
    case "close":
      console.log(await submitConfirmed(provider, await market.closePosition(await position(args[0]))));
      return;
    case "liquidate":
      console.log(await submitConfirmed(provider, await market.liquidatePosition(await position(args[0]))));
      return;
    case "outage-refund":
      console.log(await submitConfirmed(provider, await market.exitOnOutage(await position(args[0]))));
      return;
    case "fixture-fx":
      if (env.provider.kind !== "yaci" || !config.usd?.fixtureFx) throw new Error("The fixture FX command needs a local USD market.");
      console.log(await submitConfirmed(provider, await updateFixtureFx(
        context, config.usd.fixtureFx, quantity(args[0], "Microdollars per test quote token")), "fx"));
      return;
    case "fixture-reserves":
      if (!config.fixture || env.provider.kind !== "yaci") throw new Error("Fixture reserves can only change on a local fixture market.");
      console.log(await submitConfirmed(provider, await setFixtureReserves(
        context, config.fixture, config.source, config.poolAddress,
        quantity(args[0], "Base reserve"), quantity(args[1], "Quote reserve"),
      ), "pool"));
      return;
    case "pause":
    case "unpause": {
      const settings = new ProtocolSettings({ ...context, deployment: config.settings });
      const { params, datum } = await settings.read();
      const paused = command === "pause";
      if (params.paused === paused) throw new Error(`The current pause flag is already ${paused}.`);
      if (datum.next !== null) throw new Error("A Settings proposal is already pending. Run apply-settings when it becomes eligible.");
      const pending = await settings.propose({ ...params, paused }, env.provider.kind === "yaci" ? 20_000 : 180_000);
      console.log(`Proposed ${await submitConfirmed(provider, pending.built, "settings")}. Apply after ${new Date(pending.applyAfter).toISOString()}.`);
      return;
    }
    case "apply-settings": {
      const settings = new ProtocolSettings({ ...context, deployment: config.settings });
      console.log(await submitConfirmed(provider, await settings.apply(), "settings"));
      return;
    }
    default:
      throw new Error("Use status | price-proof | usd-quote | usd-init | usd-publish | usd-keeper | usd-status | inspect-preprod | deploy-fixture | deploy | observe | keeper | list | offer | withdraw | open | margin | close | liquidate | outage-refund | fixture-keeper | fixture-reserves | fixture-fx | pause | unpause | apply-settings.");
  }
}

main().catch((error: unknown) => {
  console.error(providerError(error));
  process.exitCode = 1;
});
