import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { BuiltTx, NetworkInput, UTxO } from "@meshsdk/core";

import { clearAdaDelivery, recordAdaDelivery, restoreAdaDelivery, type DeliveryReference } from "./ada-delivery.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, type MarketInput, outRef } from "./ledger.js";
import { DweltMarket, type Side } from "./market.js";
import {
  ADA_MARKET_FILE, connectMarket, createProvider, createWalletFromEnv, DEPLOYMENT_FILE, loadActiveDeployment, loadDeployment, loadEnv,
  providerError, resolveNetwork, saveDeployment, submitConfirmed, topupOnDevnet, waitUntil,
} from "./node.js";
import { type DirectMarketDeployment, DweltOracle, type FeedConfig, fixtureMarketConfig, isDirectMarket,
  type MarketConfig, type PoolMarketDeployment, registerFeed } from "./oracle.js";
import { ADA, bootstrapFixture, invertPoolSource, poolSample, readPool, sameAsset, setFixtureReserves } from "./pool.js";
import { buildMarketPublication, createMarketPublisher, findMarketPublisher, marketPublisherOracle, marketQuoteAdvances,
  PREPROD_ADA_ORACLE, readMarketPublisherEvidence, readMarketQuote, type MarketQuote } from "./pool-publisher.js";
import { bootstrapFixtureFx, findFxOracle, type FxOracle, type FxReading, type FxReport, fxReportStatus,
  updateFixtureFx, validateFxOracle, verifyStableDecimals } from "./fx.js";
import { inspectPreprod } from "./preprod.js";
import { DEFAULT_PARAMS, FIXTURE_PARAMS, launchSettings, ProtocolSettings, readSettings } from "./settings.js";
import { adaPublisherOracle, buildAdaPublication, buildMajorUsdPublication, buildUsdPublication, createAdaPublisher,
  createMajorUsdPublisher, createPublisher, majorUsdPublisherOracle, readAdaPublisherEvidence, publisherOracle,
  readMajorUsdPublisherEvidence, readPublisherEvidence, USD_REFERENCE_ASSET, type AdaPublisher } from "./usd-publisher.js";
import { readLiveAdaQuote, readLiveMajorUsdQuote, readLiveUsdQuote, type MajorUsdPair } from "./usd-source.js";
import { publisherExchangeFetch } from "./venue-fetch.js";

const decimal = (n: unknown) => typeof n === "bigint" ? n.toString() : n;
function show(value: unknown, compact = false): void {
  console.log(JSON.stringify(value, (_key, v: unknown) => decimal(v), compact ? undefined : 2));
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

const ADA_PUBLISHER_FILE = "ada-publisher.json";
const USD_REFERENCE = "USDCx redemption in USDC";
const ADA_REFERENCE = "ADA/USD spot";
const MIN_ADA_CONFIRMATION_MS = 30_000;
const TARGET_ADA_CONFIRMATION_MS = 75_000;
const adaQuote = (options: Parameters<typeof readLiveAdaQuote>[0] = {}) =>
  readLiveAdaQuote({ ...options, fetch: publisherExchangeFetch() });
const adaPublisher = {
  file: ADA_PUBLISHER_FILE, reference: ADA_REFERENCE, output: "ada", intervalMs: 10_000,
  create: createAdaPublisher, oracle: adaPublisherOracle, quote: adaQuote,
  build: buildAdaPublication, evidence: readAdaPublisherEvidence, find: findFxOracle,
};
const usdPublisher = {
  file: "usd-publisher.json", reference: USD_REFERENCE, output: "fx", intervalMs: 15_000,
  create: createPublisher, oracle: publisherOracle, quote: readLiveUsdQuote,
  build: buildUsdPublication, evidence: readPublisherEvidence, find: findFxOracle,
};
type PublisherAction = "init" | "publish" | "keeper" | "status";
type PublisherKind = "ada" | "usd" | "btc" | "eth" | "usdcx" | "night";
type ReportTimes = Pick<FxReport, "observedAtMs" | "expiresAtMs">;
type PublisherReading = { utxo: UTxO; report: ReportTimes };
type QuoteOptions = { maxAgeMs: number; notAfterMs?: number; previousObservationMs?: bigint; minRemainingMs?: number };

const majorUsdPairs = { btc: "BTC/USD", eth: "ETH/USD" } as const;
const poolMarketPairs = { usdcx: "USDCx/USD", night: "NIGHT/ADA" } as const;
const majorQuote = (pair: MajorUsdPair, options: Partial<QuoteOptions> = {}) =>
  readLiveMajorUsdQuote(pair, { ...options, fetch: publisherExchangeFetch() });

function majorPublisher(kind: keyof typeof majorUsdPairs) {
  const pair = majorUsdPairs[kind];
  return {
    file: `${kind}-publisher.json`, reference: pair, output: kind, intervalMs: 15_000,
    create: (input: MarketInput) => createMajorUsdPublisher(input, pair),
    oracle: (deployment: Awaited<ReturnType<typeof createMajorUsdPublisher>>, network: NetworkInput) =>
      majorUsdPublisherOracle(deployment, network, pair),
    quote: (options: QuoteOptions) => majorQuote(pair, options),
    build: buildMajorUsdPublication,
    evidence: (reading: FxReading) => readMajorUsdPublisherEvidence(reading, pair),
    find: findFxOracle,
  };
}

function poolMarketPublisher(kind: keyof typeof poolMarketPairs) {
  const pair = poolMarketPairs[kind];
  return {
    file: `${kind}-publisher.json`, reference: pair, output: "market", intervalMs: 30_000,
    create: (input: MarketInput) => createMarketPublisher(input, pair),
    oracle: (deployment: Awaited<ReturnType<typeof createMarketPublisher>>, network: NetworkInput) => {
      if (deployment.pair !== pair) throw new Error(`The saved publisher does not match ${pair}.`);
      return marketPublisherOracle(deployment, network);
    },
    quote: (options: QuoteOptions, input: MarketInput) =>
      readMarketQuote(input, pair, { ...options, minRemainingMs: MIN_ADA_CONFIRMATION_MS }),
    build: buildMarketPublication,
    evidence: readMarketPublisherEvidence,
    find: findMarketPublisher,
    advances: marketQuoteAdvances,
    sourceReference: ({ evidence }: MarketQuote) => evidence.ada && {
      txHash: evidence.ada.txHash, outputIndex: evidence.ada.outputIndex, observedAtMs: evidence.ada.observedAtMs.toString(),
    },
  };
}

async function runPublisher<
  D extends { network: string },
  Q extends { report: ReportTimes; observations?: readonly { observedAtMs: bigint }[]; sourceValidFromMs?: bigint },
  R extends PublisherReading,
  O extends Pick<FxOracle, "address" | "policyId" | "tokenName" | "maxAgeMs">,
>(kind: PublisherKind, action: PublisherAction, ops: {
  file: string; reference: string; output: string; intervalMs: number;
  create(input: MarketInput): Promise<D>;
  oracle(deployment: D, network: NetworkInput): O;
  quote(options: QuoteOptions, input: MarketInput): Promise<Q>;
  build(input: MarketInput, deployment: D, quote: Q, current?: R): Promise<BuiltTx>;
  find(provider: MarketInput["provider"], oracle: O): Promise<R | undefined>;
  evidence(reading: R): unknown;
  advances?(current: R, quote: Q): boolean;
  sourceReference?(quote: Q): DeliveryReference | undefined;
}) {
  let saved = existsSync(ops.file);
  const catalogFeed = kind !== "ada" && kind !== "usd";
  const canInitialize = action === "init" || (action === "keeper" && catalogFeed);
  if (!saved && !canInitialize) throw new Error(`Initialize the publisher with ${kind}-init first.`);
  const env = environment(action !== "status", true);
  if (catalogFeed && env.network !== "preprod" && env.provider.kind !== "yaci") {
    throw new Error(`Use Cardano Preprod for the ${ops.reference} publisher.`);
  }
  const durable = kind !== "usd";
  const pendingFile = `${kind}-pending.json`;
  const client = action === "status"
    ? { provider: createProvider(env.provider), wallet: undefined }
    : await createWalletFromEnv(env);
  const input = { ...client, network: await resolveNetwork(env, client.provider) };
  const { provider } = input;
  if (kind === "ada" && !saved && env.provider.kind === "yaci" && env.provider.adminUrl && client.wallet) {
    const address = await client.wallet.getChangeAddress();
    if ((await provider.fetchAddressUTxOs(address)).length === 0) {
      await topupOnDevnet(provider, address, "10");
      await topupOnDevnet(provider, address, "200");
    }
  }
  const deployment = saved ? JSON.parse(readFileSync(ops.file, "utf8")) as D : await ops.create(input);
  const oracle = ops.oracle(deployment, input.network);
  const identity = { network: deployment.network, oracle, reference: ops.reference };
  function savePublisher() {
    if (saved) return;
    writeFileSync(ops.file, `${JSON.stringify(deployment, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    saved = true;
  }
  if (catalogFeed && canInitialize) savePublisher();
  let pending = durable && action !== "status" ? await restoreAdaDelivery(input, oracle.policyId, pendingFile) : undefined;
  let lastReading: R | undefined;

  function health(current: R | undefined, now: number) {
    return {
      feedStatus: current ? fxReportStatus(current.report, oracle.maxAgeMs, BigInt(now)) : "missing",
      ...current && { output: outRef(current.utxo), expiresAtMs: current.report.expiresAtMs },
    };
  }

  async function reconcile(delivery: NonNullable<typeof pending>, current: R | undefined, tipTime: number) {
    if (delivery.reference && current?.utxo.input.txHash !== delivery.txHash) {
      const source = await findFxOracle(provider, PREPROD_ADA_ORACLE);
      const reference = delivery.reference;
      if (source && source.report.observedAtMs > BigInt(reference.observedAtMs) &&
        (source.utxo.input.txHash !== reference.txHash || source.utxo.input.outputIndex !== reference.outputIndex)) {
        current = await ops.find(provider, oracle);
        if (current?.utxo.input.txHash !== delivery.txHash) {
          clearAdaDelivery(pendingFile);
          pending = undefined;
          return { ...identity, txHash: delivery.txHash, ...health(current, Math.max(tipTime, Date.now())),
            publication: "superseded" as const };
        }
      }
    }
    const result = await delivery.check(tipTime, current?.utxo.input.txHash);
    const status = { ...identity, txHash: delivery.txHash, ...health(current, Math.max(tipTime, Date.now())), publication: result.state };
    if (result.state === "pending") return { ...status, validUntilMs: result.validUntilMs, deliveryError: result.deliveryError };
    clearAdaDelivery(pendingFile);
    pending = undefined;
    return result.state === "confirmed" && current
      ? { ...status, updated: true, report: current.report, observations: ops.evidence(current) }
      : status;
  }

  async function tick() {
    const current = await ops.find(provider, oracle);
    lastReading = current;
    if (pending) return reconcile(pending, current, await chainTime(provider));
    if (action === "status" || (action === "init" && current)) {
      const time = current ? await chainTime(provider) : 0;
      const status = current
        ? fxReportStatus(current.report, oracle.maxAgeMs, BigInt(durable ? Math.max(time, Date.now()) : time)) : "missing";
      return {
        ...identity, status,
        ...current && { output: outRef(current.utxo), report: current.report, observations: ops.evidence(current) },
      };
    }
    if (!current && !canInitialize) throw new Error(`The publisher output is missing. Run ${kind}-init to recover initialization.`);
    const notAfterMs = durable ? await chainTime(provider) : undefined;
    const quote = await ops.quote({ maxAgeMs: oracle.maxAgeMs, notAfterMs, ...(durable && {
      previousObservationMs: current?.report.observedAtMs,
      minRemainingMs: TARGET_ADA_CONFIRMATION_MS,
    }) }, input);
    if (current && !(ops.advances?.(current, quote) ?? current.report.observedAtMs < quote.report.observedAtMs)) {
      return { ...identity, output: outRef(current.utxo), updated: false, report: current.report,
        ...(durable && health(current, Date.now())) };
    }
    const observed = Math.max(Number(quote.sourceValidFromMs ?? quote.report.observedAtMs),
      ...(quote.observations?.map((observation) => Number(observation.observedAtMs)) ?? []));
    const expiry = Number(quote.report.expiresAtMs);
    if (durable && expiry - Date.now() < MIN_ADA_CONFIRMATION_MS) {
      throw new Error(`The ${ops.reference} report leaves less than 30 seconds for confirmation.`);
    }
    await waitUntil(provider, observed, Math.max(0, Math.min(60_000, expiry - Date.now())));
    const built = await ops.build(input, deployment, quote, current);
    savePublisher();
    if (notAfterMs !== undefined) {
      pending = await recordAdaDelivery(built, oracle.policyId, pendingFile, ops.sourceReference?.(quote));
      return reconcile(pending, current, notAfterMs);
    }
    const txHash = await submitConfirmed(provider, built, ops.output);
    return { ...identity, txHash, updated: true, ...quote };
  }

  if (action !== "keeper") {
    const deadline = Date.now() + 180_000;
    let result = await tick();
    while (pending && Date.now() < deadline) {
      await sleep(4_000);
      try {
        result = await tick();
      } catch (error) {
        console.error(providerError(error));
      }
    }
    if (pending) throw new Error(`${ops.reference} publication ${pending.txHash} is awaiting confirmation. Check ${kind}-status before retrying.`);
    if ("publication" in result && (result.publication === "expired" || result.publication === "superseded")) {
      throw new Error(`${ops.reference} publication ${result.txHash} ${result.publication} before confirmation.`);
    }
    show(result);
    return;
  }
  let lastHealth = "";
  let nextHeartbeat = 0;
  for (;;) {
    let interval = ops.intervalMs;
    try {
      const result = await tick();
      if (durable) {
        const publication = "publication" in result ? result.publication : "idle";
        if (publication === "superseded") interval = 4_000;
        const feedStatus = "feedStatus" in result ? result.feedStatus : undefined;
        const currentHealth = `${feedStatus}/${publication}/${"deliveryError" in result ? result.deliveryError : ""}`;
        if (currentHealth !== lastHealth || Date.now() >= nextHeartbeat || publication === "confirmed") {
          show({ event: `${kind}-publisher`, ...result }, true);
          lastHealth = currentHealth;
          nextHeartbeat = Date.now() + 60_000;
        }
      } else if ("txHash" in result) {
        show(result);
      }
    } catch (error) {
      if (durable) {
        console.error(JSON.stringify({ event: `${kind}-publisher-error`, ...identity, ...health(lastReading, Date.now()),
          pendingTxHash: pending?.txHash, message: providerError(error) }, (_key, value) => decimal(value)));
        lastHealth = "";
      } else {
        console.error(providerError(error));
      }
    }
    await sleep(pending ? 4_000 : interval);
  }
}

async function deployAda() {
  if (loadDeployment(ADA_MARKET_FILE)) throw new Error(`${ADA_MARKET_FILE} already exists. Keep its identity if the market has funds.`);
  if (!existsSync(ADA_PUBLISHER_FILE)) throw new Error("Run ada-init to publish the first ADA/USD report.");
  const env = environment(false);
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const publisher = JSON.parse(readFileSync(ADA_PUBLISHER_FILE, "utf8")) as AdaPublisher;
  const feed = adaPublisherOracle(publisher, network);
  const market: DirectMarketDeployment = {
    kind: "direct", network: publisher.network, baseSymbol: "ADA", baseDecimals: 6, feed,
    usd: { maxLeverage: 10, maintenanceBps: 500, outageMs: 900_000 },
  };
  const contract = new DweltMarket({ provider, network, deployment: market });
  await contract.oracle.tradingPrice();
  saveDeployment(market, ADA_MARKET_FILE);
  show({ network: publisher.network, market: contract.address, feed, deployment: ADA_MARKET_FILE });
}

type SourceConfig = Omit<FeedConfig, "settings"> & MarketConfig & {
  baseSymbol: string;
  baseDecimals: number;
  applyDelay?: number;
  usd?: PoolMarketDeployment["usd"];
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
  const market: PoolMarketDeployment = {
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
  const [entry = "status", ...tail] = process.argv.slice(2);
  const explicitPool = entry === "pool";
  const [command = "status", ...args] = explicitPool ? tail : [entry, ...tail];
  if (command === "usd-quote" || command === "ada-quote") {
    show(command === "ada-quote"
      ? { asset: ADA, reference: ADA_REFERENCE, ...await adaQuote() }
      : { asset: USD_REFERENCE_ASSET, reference: USD_REFERENCE, ...await readLiveUsdQuote() });
    return;
  }
  if (command === "btc-quote" || command === "eth-quote") {
    const pair = majorUsdPairs[command === "btc-quote" ? "btc" : "eth"];
    show({ pair, ...await majorQuote(pair) });
    return;
  }
  if (command === "usdcx-quote" || command === "night-quote") {
    const pair = poolMarketPairs[command === "usdcx-quote" ? "usdcx" : "night"];
    const env = environment(false, true);
    const provider = createProvider(env.provider);
    const network = await resolveNetwork(env, provider);
    show({ pair, ...await readMarketQuote({ provider, network }, pair) });
    return;
  }
  const publisher = /^(ada|usd|btc|eth|usdcx|night)-(init|publish|keeper|status)$/.exec(command);
  if (publisher) {
    const action = publisher[2] as PublisherAction;
    if (publisher[1] === "ada") await runPublisher("ada", action, adaPublisher);
    else if (publisher[1] === "usd") await runPublisher("usd", action, usdPublisher);
    else if (publisher[1] === "btc" || publisher[1] === "eth") await runPublisher(publisher[1], action, majorPublisher(publisher[1]));
    else if (publisher[1] === "usdcx" || publisher[1] === "night") await runPublisher(publisher[1], action, poolMarketPublisher(publisher[1]));
    return;
  }
  if (command === "deploy-ada") {
    await deployAda();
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
  const readOnly = command === "price-proof" || command === "status" || command === "list";
  if (command === "status" && !hasBundledBlueprint()) {
    console.log("No blueprint bundled. Run `just build-on-chain` first.");
    return;
  }
  if (command === "status" && !existsSync(DEPLOYMENT_FILE) && !existsSync(ADA_MARKET_FILE)) {
    console.log("No market deployment saved. Run deploy-ada or deploy-fixture first.");
    return;
  }
  const env = environment(!readOnly);
  const networkName = env.provider.kind === "yaci" ? "devnet" : env.network;
  const poolCommand = explicitPool || ["observe", "keeper", "fixture-keeper", "fixture-reserves", "fixture-fx",
    "pause", "unpause", "apply-settings"].includes(command);
  const config = poolCommand ? loadDeployment() : loadActiveDeployment(networkName);
  if (!config) throw new Error("No market deployed on the selected network.");
  if (readOnly) {
    const provider = createProvider(env.provider);
    const market = new DweltMarket({ provider, network: await resolveNetwork(env, provider), deployment: config });
    if (command === "price-proof") show(await market.oracle.priceProof());
    else if (command === "status") show({ market: market.address, feed: market.oracle.address, ...await market.readPrice() });
    else show({ offers: await market.listOffers(), positions: await market.listPositions() });
    return;
  }
  const context = await connectMarket(env, config);
  const { market, provider } = context;
  const pool = isDirectMarket(config) ? null : config;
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
      if (!pool) throw new Error("The pool keeper needs a pool deployment.");
      const oracle = new DweltOracle({ ...context, deployment: pool });
      const simulate = command === "fixture-keeper";
      if (simulate && (env.provider.kind !== "yaci" || !pool.fixture || !pool.usd?.fixtureFx)) {
        throw new Error("The fixture keeper requires a local ADA/USD simulation.");
      }
      const stableReserves = [505n, 516n, 527n, 512n, 501n, 492n];
      const maxValidityMs = simulate ? Math.floor(pool.windowMs / 2) : undefined;
      let step = 0;
      for (;;) {
        try {
          const [{ datum }, settings] = await Promise.all([
            oracle.current(), readSettings(provider, oracle.settings),
          ]);
          if (settings.params.paused) {
            await sleep(5_000);
            continue;
          }
          if (simulate && pool.fixture && pool.usd?.fixtureFx) {
            const stableReserve = stableReserves[step % stableReserves.length] * 1_000_000n;
            await submitConfirmed(provider, await setFixtureReserves(context, pool.fixture, pool.source,
              pool.poolAddress, 1_000_000_000n, stableReserve), "pool");
            await submitConfirmed(provider, await updateFixtureFx(context, pool.usd.fixtureFx, 980_000n), "fx");
            step++;
          }
          await waitUntil(provider, Number(datum.lastObservationUpperMs) + settings.params.minGapMs);
          console.log(`Published ${await submitConfirmed(provider, await oracle.observe(maxValidityMs), "feed")}`);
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
      if (env.provider.kind !== "yaci" || !pool?.usd?.fixtureFx) throw new Error("The fixture FX command needs a local USD market.");
      console.log(await submitConfirmed(provider, await updateFixtureFx(
        context, pool.usd.fixtureFx, quantity(args[0], "Microdollars per test quote token")), "fx"));
      return;
    case "fixture-reserves":
      if (!pool?.fixture || env.provider.kind !== "yaci") throw new Error("Fixture reserves can only change on a local fixture market.");
      console.log(await submitConfirmed(provider, await setFixtureReserves(
        context, pool.fixture, pool.source, pool.poolAddress,
        quantity(args[0], "Base reserve"), quantity(args[1], "Quote reserve"),
      ), "pool"));
      return;
    case "pause":
    case "unpause": {
      if (!pool) throw new Error("Settings apply to pool deployments.");
      const settings = new ProtocolSettings({ ...context, deployment: pool.settings });
      const { params, datum } = await settings.read();
      const paused = command === "pause";
      if (params.paused === paused) throw new Error(`The current pause flag is already ${paused}.`);
      if (datum.next !== null) throw new Error("A Settings proposal is already pending. Run apply-settings when it becomes eligible.");
      const pending = await settings.propose({ ...params, paused }, env.provider.kind === "yaci" ? 20_000 : 180_000);
      console.log(`Proposed ${await submitConfirmed(provider, pending.built, "settings")}. Apply after ${new Date(pending.applyAfter).toISOString()}.`);
      return;
    }
    case "apply-settings": {
      if (!pool) throw new Error("Settings apply to pool deployments.");
      const settings = new ProtocolSettings({ ...context, deployment: pool.settings });
      console.log(await submitConfirmed(provider, await settings.apply(), "settings"));
      return;
    }
    default:
      throw new Error("Use status | price-proof | {ada,usd,btc,eth,usdcx,night}-{quote,init,publish,keeper,status} | deploy-ada | inspect-preprod | deploy-fixture | deploy | observe | keeper | list | offer | withdraw | open | margin | close | liquidate | outage-refund | fixture-keeper | fixture-reserves | fixture-fx | pause | unpause | apply-settings.");
  }
}

main().catch((error: unknown) => {
  console.error(providerError(error));
  process.exitCode = 1;
});
