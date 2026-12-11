import {
  type BuiltTx, type Data, guard, mConStr0, mint, networkConfig, type NetworkInput, type PlutusScript,
  output, resolveScriptHash, scriptAddress, serializeAddressObj, spend, TxBuilder, type TxPart, type UTxO, validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, decodeData, fieldsOf } from "./data.js";
import { type FxOracle, type FxReading, type FxReport, fxReportData } from "./fx.js";
import { activeSigner, hasAsset, lovelace, type MarketInput, validityAtTip } from "./ledger.js";
import { ADA, type AssetId, sameAsset } from "./pool.js";
import {
  type AdaTradeObservation, DEFAULT_ADA_MAX_AGE_MS, DEFAULT_USD_MAX_AGE_MS, isMajorUsdPair,
  type LiveAdaQuote, type LiveMajorUsdQuote, type LiveUsdQuote, type MajorUsdPair, type MajorUsdTradeObservation,
  reportFromAdaTrades, reportFromMajorUsdTrades, reportFromUsdTrades, type UsdTradeObservation,
} from "./usd-source.js";

const MARKER = "4658";
const ADA_MARKER = "4144";
const LOCKED_ADA = 4_000_000n;
const MAX_VALIDITY_MS = 60_000;
export const USD_REFERENCE_ASSET: AssetId = {
  policyId: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34",
  tokenName: "5553444378",
};

export type AdaPublisher = {
  network: string;
  owner: string;
  seed: UTxO["input"];
  maxAgeMs: number;
};
export type UsdPublisher = AdaPublisher & { stableAsset: AssetId };
export type MajorUsdPublisher = AdaPublisher & { pair: MajorUsdPair };
type ReportOracle = Omit<FxOracle, "stableAsset">;

function networkName(network: NetworkInput) {
  return typeof network === "string" ? network : network.name;
}

function validDeployment(deployment: AdaPublisher, network: NetworkInput): boolean {
  const { owner, seed, maxAgeMs } = deployment;
  return !(deployment.network !== networkName(network) || !/^[a-f0-9]{56}$/.test(owner) ||
    !seed || !/^[a-f0-9]{64}$/.test(seed.txHash) ||
    !Number.isSafeInteger(seed.outputIndex) || seed.outputIndex < 0 ||
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1_000 || maxAgeMs > 3_600_000);
}

function publisherScript(deployment: UsdPublisher, network: NetworkInput) {
  const { owner, seed, stableAsset, maxAgeMs } = deployment;
  if (!validDeployment(deployment, network) || !stableAsset || !sameAsset(stableAsset, USD_REFERENCE_ASSET)) {
    throw new Error("Invalid USD publisher deployment or network.");
  }
  return scriptFromBlueprint("publisher.mint", [
    owner, mConStr0([seed.txHash, seed.outputIndex]), stableAsset.policyId, stableAsset.tokenName, maxAgeMs,
  ]);
}

function spotPublisherScript(deployment: AdaPublisher, network: NetworkInput, pair: "ADA/USD" | MajorUsdPair) {
  const { owner, seed, maxAgeMs } = deployment;
  if (!validDeployment(deployment, network)) throw new Error(`Invalid ${pair} publisher deployment or network.`);
  return scriptFromBlueprint("spot_feed.spot_feed.mint", [owner, mConStr0([seed.txHash, seed.outputIndex]), maxAgeMs]);
}

function oracleForScript(script: PlutusScript, tokenName: string, maxAgeMs: number, network: NetworkInput): ReportOracle {
  const policyId = resolveScriptHash(script.code, script.version);
  return {
    address: serializeAddressObj(scriptAddress(policyId), networkConfig(network).networkId),
    policyId, tokenName, maxAgeMs,
  };
}

export function publisherOracle(deployment: UsdPublisher, network: NetworkInput): FxOracle {
  const oracle = oracleForScript(publisherScript(deployment, network), MARKER, deployment.maxAgeMs, network);
  return { ...oracle, stableAsset: deployment.stableAsset };
}

export function adaPublisherOracle(deployment: AdaPublisher, network: NetworkInput): FxOracle {
  const script = spotPublisherScript(deployment, network, "ADA/USD");
  return { ...oracleForScript(script, ADA_MARKER, deployment.maxAgeMs, network), stableAsset: ADA };
}

export function majorUsdPublisherOracle(deployment: MajorUsdPublisher, network: NetworkInput, expectedPair: MajorUsdPair) {
  if (!isMajorUsdPair(expectedPair) || deployment.pair !== expectedPair) {
    throw new Error(`The publisher deployment must be for ${expectedPair}.`);
  }
  const script = spotPublisherScript(deployment, network, expectedPair);
  return { ...oracleForScript(script, ADA_MARKER, deployment.maxAgeMs, network), pair: expectedPair };
}

async function publisherSeed(input: MarketInput, maxAgeMs: number, label: string, seedRef?: UTxO["input"]): Promise<AdaPublisher> {
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const { utxos } = await builder.readPayer(signer.wallet);
  const seed = seedRef ? utxos.find(({ txHash, outputIndex }) => txHash === seedRef.txHash && outputIndex === seedRef.outputIndex) : utxos[0];
  if (!seed && seedRef) throw new Error(`The selected ${label} seed is missing from the publisher wallet.`);
  if (!seed) throw new Error(`Fund the ${label} publisher wallet before initializing the feed.`);
  return {
    network: networkName(input.network),
    owner: signer.key,
    seed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    maxAgeMs,
  };
}

export async function createPublisher(input: MarketInput): Promise<UsdPublisher> {
  return { ...await publisherSeed(input, DEFAULT_USD_MAX_AGE_MS, "USDCx/USD"), stableAsset: USD_REFERENCE_ASSET };
}

export function createAdaPublisher(input: MarketInput): Promise<AdaPublisher> {
  return publisherSeed(input, DEFAULT_ADA_MAX_AGE_MS, "ADA/USD");
}

export async function createMajorUsdPublisher(input: MarketInput, pair: MajorUsdPair, seed?: UTxO["input"]): Promise<MajorUsdPublisher> {
  if (!isMajorUsdPair(pair)) throw new Error("Initialize a BTC/USD or ETH/USD publisher.");
  return { ...await publisherSeed(input, DEFAULT_ADA_MAX_AGE_MS, pair, seed), pair };
}

const utf8Hex = (value: string) => Buffer.from(value).toString("hex");
type SpotUsdObservation = AdaTradeObservation | MajorUsdTradeObservation;

function evidenceData(observations: readonly (UsdTradeObservation | SpotUsdObservation)[]): Data {
  return observations.map((observation) => mConStr0([
    utf8Hex(observation.venue),
    ...(observation.pair !== "USDC/USD" ? [utf8Hex(observation.pair)] : []),
    utf8Hex(observation.tradeId), observation.observedAtMs, observation.usdMicros,
  ]));
}

function validateReportEvidence<T extends UsdTradeObservation | SpotUsdObservation>(
  report: FxReport, observations: readonly T[], calculate: (trades: readonly T[], lifetime: number) => FxReport,
) {
  const lifetime = Number(report.expiresAtMs - report.observedAtMs);
  const computed = calculate(observations, lifetime);
  if (computed.stableUsdMicros !== report.stableUsdMicros || computed.observedAtMs !== report.observedAtMs) {
    throw new Error("The USD report does not match its source evidence.");
  }
}

function evidenceList(reading: FxReading) {
  const cbor = reading.utxo.output.plutusData;
  if (!cbor) throw new Error("The USD publisher output is missing an inline datum.");
  const [generic] = fieldsOf(decodeData(cbor), 0, 1);
  const [fields] = fieldsOf(generic, 2, 1);
  const matches = fields.map?.filter(({ k }) => k.int !== undefined && asInt(k) === 4n);
  const evidence = matches?.length === 1 && matches[0].v.list;
  if (!evidence) throw new Error("The USD publisher output is missing unique venue evidence.");
  return evidence;
}

export function readPublisherEvidence(reading: FxReading): UsdTradeObservation[] {
  const observations = evidenceList(reading).map((item): UsdTradeObservation => {
    const [source, id, time, value] = fieldsOf(item, 0, 4);
    const venue = Buffer.from(asBytes(source), "hex").toString();
    if (venue !== "gemini" && venue !== "bitstamp" && venue !== "kraken") throw new Error("Unknown market-data venue.");
    return { venue, pair: "USDC/USD",
      tradeId: Buffer.from(asBytes(id), "hex").toString(), observedAtMs: asInt(time), usdMicros: asInt(value) };
  });
  validateReportEvidence(reading.report, observations, reportFromUsdTrades);
  return observations;
}

function readSpotUsdEvidence<P extends SpotUsdObservation["pair"]>(reading: FxReading, expectedPair: P) {
  return evidenceList(reading).map((item) => {
    const [source, market, id, time, value] = fieldsOf(item, 0, 5);
    const venue = Buffer.from(asBytes(source), "hex").toString();
    const pair = Buffer.from(asBytes(market), "hex").toString();
    if (venue !== "coinbase" && venue !== "bitstamp" && venue !== "kraken") throw new Error("Unknown market-data venue.");
    if (pair !== expectedPair) throw new Error(`Incorrect market pair in ${expectedPair} publisher evidence.`);
    return { venue, pair: expectedPair, tradeId: Buffer.from(asBytes(id), "hex").toString(),
      observedAtMs: asInt(time), usdMicros: asInt(value) } as const;
  });
}

export function readAdaPublisherEvidence(reading: FxReading): AdaTradeObservation[] {
  const observations = readSpotUsdEvidence(reading, "ADA/USD");
  validateReportEvidence(reading.report, observations, reportFromAdaTrades);
  return observations;
}

export function readMajorUsdPublisherEvidence(reading: FxReading, pair: MajorUsdPair): MajorUsdTradeObservation[] {
  const observations = readSpotUsdEvidence(reading, pair);
  validateReportEvidence(reading.report, observations, (trades, lifetime) => reportFromMajorUsdTrades(pair, trades, lifetime));
  return observations;
}

export async function buildUsdPublication(
  input: MarketInput, deployment: UsdPublisher, quote: LiveUsdQuote, current?: FxReading,
): Promise<BuiltTx> {
  const script = publisherScript(deployment, input.network);
  const oracle = oracleForScript(script, MARKER, deployment.maxAgeMs, input.network);
  validateReportEvidence(quote.report, quote.observations, reportFromUsdTrades);
  return buildPublication(input, deployment, quote, { script, oracle, label: "USD", outputLabel: "fx" }, current);
}

export async function buildAdaPublication(
  input: MarketInput, deployment: AdaPublisher, quote: LiveAdaQuote, current?: FxReading,
): Promise<BuiltTx> {
  const script = spotPublisherScript(deployment, input.network, "ADA/USD");
  const oracle = oracleForScript(script, ADA_MARKER, deployment.maxAgeMs, input.network);
  validateReportEvidence(quote.report, quote.observations, reportFromAdaTrades);
  return buildPublication(input, deployment, quote, { script, oracle, label: "ADA/USD", outputLabel: "ada" }, current);
}

export async function buildMajorUsdPublication(
  input: MarketInput, deployment: MajorUsdPublisher, quote: LiveMajorUsdQuote, current?: FxReading,
): Promise<BuiltTx> {
  const { pair, maxAgeMs } = deployment;
  if (!isMajorUsdPair(pair)) throw new Error("Publish one of BTC/USD or ETH/USD.");
  const script = spotPublisherScript(deployment, input.network, pair);
  const oracle = oracleForScript(script, ADA_MARKER, maxAgeMs, input.network);
  validateReportEvidence(quote.report, quote.observations, (trades, lifetime) => reportFromMajorUsdTrades(pair, trades, lifetime));
  if (current) readMajorUsdPublisherEvidence(current, pair);
  const outputLabel = pair === "BTC/USD" ? "btc" : "eth";
  return buildPublication(input, deployment, quote, { script, oracle, label: pair, outputLabel }, current);
}

async function buildPublication(
  input: MarketInput, deployment: AdaPublisher, quote: LiveUsdQuote | LiveAdaQuote | LiveMajorUsdQuote,
  { script, oracle, label, outputLabel }: {
    script: PlutusScript;
    oracle: ReportOracle;
    label: "USD" | "ADA/USD" | MajorUsdPair;
    outputLabel: "fx" | "ada" | "btc" | "eth";
  }, current?: FxReading,
): Promise<BuiltTx> {
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  if (signer.key !== deployment.owner) throw new Error(`The configured wallet does not own this ${label} publisher.`);
  const markerUnit = oracle.policyId + oracle.tokenName;
  if (current && (current.utxo.output.address !== oracle.address || !hasAsset(current.utxo, markerUnit))) {
    throw new Error(`The current output does not belong to this ${label} publisher.`);
  }
  const { report } = quote;
  if (current && report.observedAtMs <= current.report.observedAtMs) {
    throw new Error("The source has no newer observation to publish.");
  }
  if (report.expiresAtMs - report.observedAtMs > BigInt(deployment.maxAgeMs) ||
    report.expiresAtMs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid ${label} publication or source evidence.`);
  }
  const maxWidth = outputLabel === "fx" ? MAX_VALIDITY_MS : deployment.maxAgeMs;
  const range = await validityAtTip(input, maxWidth, Number(report.expiresAtMs));
  if (quote.observations.some((trade) => trade.observedAtMs > BigInt(range.from))) {
    throw new Error("The chain tip has not reached the source timestamp yet.");
  }
  const datum = fxReportData(report, evidenceData(quote.observations));
  const redeemer = (tx: { output: (label: string) => number }) => mConStr0([tx.output(outputLabel)]);
  const parts: TxPart[] = [
    validity(range),
    guard.pubKey({ keyHash: signer.key }),
    output({
      label: outputLabel, address: oracle.address,
      value: { lovelace: current ? lovelace(current.utxo) : LOCKED_ADA, [markerUnit]: 1n },
      datum: { type: "inline", data: datum },
    }),
  ];
  if (current) {
    parts.push(spend.plutus({ utxo: current.utxo, script, redeemer: { data: redeemer } }));
  } else {
    const payer = await builder.readPayer(signer.wallet);
    const seed = payer.utxos.find(({ txHash, outputIndex }) =>
      txHash === deployment.seed.txHash && outputIndex === deployment.seed.outputIndex);
    if (!seed) throw new Error("The publisher seed output is spent or unavailable. Check the recorded publisher address.");
    parts.push(spend.pubKey({ utxo: seed }), mint.plutus({ script, assets: { [oracle.tokenName]: 1n }, redeemer: { data: redeemer } }));
  }
  return builder.build(parts, { payer: signer.wallet });
}
