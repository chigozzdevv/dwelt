import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { BuiltTx, NetworkInput, UTxO } from "@meshsdk/core";

import { clearAdaDelivery, recordAdaDelivery, restoreAdaDelivery, type DeliveryReference } from "./ada-delivery.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, type MarketInput, outRef } from "./ledger.js";
import { type LendingCommand, lendingCommands, runLendingCommand } from "./lending-cli.js";
import { runNativeCommand } from "./native-cli.js";
import {
  createProvider, createWalletFromEnv, loadEnv, providerError, resolveNetwork, submitConfirmed, topupOnDevnet, waitUntil,
} from "./node.js";
import { ADA, bootstrapFixture, invertPoolSource, poolSample, readPool, sameAsset, setFixtureReserves } from "./pool.js";
import { buildMarketPublication, createMarketPublisher, findMarketPublisher, marketPublisherOracle, marketQuoteAdvances,
  PREPROD_ADA_ORACLE, readMarketPublisherEvidence, readMarketQuote, type MarketQuote } from "./pool-publisher.js";
import { bootstrapFixtureFx, findFxOracle, type FxOracle, type FxReading, type FxReport, fxReportStatus,
  updateFixtureFx, validateFxOracle, verifyStableDecimals } from "./fx.js";
import { inspectPreprod } from "./preprod.js";
import { adaPublisherOracle, buildAdaPublication, buildMajorUsdPublication, buildUsdPublication, createAdaPublisher,
  createMajorUsdPublisher, createPublisher, majorUsdPublisherOracle, readAdaPublisherEvidence, publisherOracle,
  readMajorUsdPublisherEvidence, readPublisherEvidence, USD_REFERENCE_ASSET } from "./usd-publisher.js";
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

async function main() {
  const [command = "status", ...args] = process.argv.slice(2);
  const lending = lendingCommands.find((item: LendingCommand) => item === command);
  if (lending) {
    await runLendingCommand(lending, args, environment(lending !== "lending-status"));
    return;
  }
  if (["feed-register", "feed-read", "feed-status", "feed-reference", "feed-observe", "feed-keeper", "feed-swap",
    "feed-pause", "feed-unpause", "feed-apply-settings"].includes(command)) {
    await runNativeCommand(command, args, environment(command !== "feed-read" && command !== "feed-status"));
    return;
  }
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
  if (command === "inspect-preprod") {
    const report = await inspectPreprod();
    show(report);
    if (!report.lookupsComplete) process.exitCode = 1;
    return;
  }
  if (command === "status") {
    console.log(hasBundledBlueprint()
      ? "Use lending-status for the shared ADA pool or feed-status for the native oracle."
      : "No blueprint bundled. Run `just build-on-chain` first.");
    return;
  }
  throw new Error("Use lending-{init,status,supply,withdraw,borrow,repay,top-up,withdraw-collateral,liquidate,keeper} | feed-{register,read,status,reference,observe,keeper,swap,pause,unpause,apply-settings} | {ada,usd,btc,eth,usdcx,night}-{quote,init,publish,keeper,status} | inspect-preprod.");
}

main().catch((error: unknown) => {
  console.error(providerError(error));
  process.exitCode = 1;
});
