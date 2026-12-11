import {
  type BuiltTx, type Data, guard, mConStr0, mint, networkConfig, type NetworkInput,
  output, resolveScriptHash, scriptAddress, serializeAddressObj, spend, TxBuilder, type TxPart, type UTxO, validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, decodeData, fieldsOf } from "./data.js";
import { type FxOracle, type FxReading, type FxReport, fxReportData } from "./fx.js";
import { activeSigner, lovelace, type MarketInput, validityAtTip } from "./ledger.js";
import { type AssetId, sameAsset } from "./pool.js";
import { DEFAULT_USD_MAX_AGE_MS, type LiveUsdQuote, reportFromUsdTrades, type UsdTradeObservation } from "./usd-source.js";

const MARKER = "4658";
const LOCKED_ADA = 4_000_000n;
const MAX_VALIDITY_MS = 60_000;
export const USD_REFERENCE_ASSET: AssetId = {
  policyId: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34",
  tokenName: "5553444378",
};

export type UsdPublisher = {
  network: string;
  owner: string;
  seed: UTxO["input"];
  stableAsset: AssetId;
  maxAgeMs: number;
};

function networkName(network: NetworkInput) {
  return typeof network === "string" ? network : network.name;
}

function publisherScript(deployment: UsdPublisher, network: NetworkInput) {
  const { owner, seed, stableAsset, maxAgeMs } = deployment;
  if (deployment.network !== networkName(network) || !stableAsset || !sameAsset(stableAsset, USD_REFERENCE_ASSET) ||
    !/^[a-f0-9]{56}$/.test(owner) || !seed || !/^[a-f0-9]{64}$/.test(seed.txHash) ||
    !Number.isSafeInteger(seed.outputIndex) || seed.outputIndex < 0 ||
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1_000 || maxAgeMs > 3_600_000) {
    throw new Error("Invalid USD publisher deployment or network.");
  }
  return scriptFromBlueprint("publisher.mint", [
    owner, mConStr0([seed.txHash, seed.outputIndex]), stableAsset.policyId, stableAsset.tokenName, maxAgeMs,
  ]);
}

export function publisherOracle(deployment: UsdPublisher, network: NetworkInput): FxOracle {
  const script = publisherScript(deployment, network);
  const policyId = resolveScriptHash(script.code, script.version);
  return {
    address: serializeAddressObj(scriptAddress(policyId), networkConfig(network).networkId),
    policyId, tokenName: MARKER, stableAsset: deployment.stableAsset, maxAgeMs: deployment.maxAgeMs,
  };
}

export async function createPublisher(input: MarketInput): Promise<UsdPublisher> {
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const seed = (await builder.readPayer(signer.wallet)).utxos[0];
  if (!seed) throw new Error("Fund the USD publisher wallet before initializing the feed.");
  return {
    network: networkName(input.network),
    owner: signer.key,
    seed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    stableAsset: USD_REFERENCE_ASSET,
    maxAgeMs: DEFAULT_USD_MAX_AGE_MS,
  };
}

function evidenceData(quote: LiveUsdQuote): Data {
  return quote.observations.map((observation) => mConStr0([
    Buffer.from(observation.venue).toString("hex"), Buffer.from(observation.tradeId).toString("hex"),
    observation.observedAtMs, observation.usdMicros,
  ]));
}

function validateReportEvidence(report: FxReport, observations: readonly UsdTradeObservation[]) {
  const lifetime = Number(report.expiresAtMs - report.observedAtMs);
  const computed = reportFromUsdTrades(observations, lifetime);
  if (computed.stableUsdMicros !== report.stableUsdMicros || computed.observedAtMs !== report.observedAtMs) {
    throw new Error("The USD report does not match its source evidence.");
  }
}

export function readPublisherEvidence(reading: FxReading): UsdTradeObservation[] {
  const [generic] = fieldsOf(decodeData(reading.utxo.output.plutusData!), 0, 1);
  const [fields] = fieldsOf(generic, 2, 1);
  const evidence = fields.map?.find(({ k }) => k.int !== undefined && asInt(k) === 4n)?.v.list;
  if (!evidence) throw new Error("The USD publisher output is missing venue evidence.");
  const observations = evidence.map((item): UsdTradeObservation => {
    const [source, id, time, value] = fieldsOf(item, 0, 4);
    const venue = Buffer.from(asBytes(source), "hex").toString();
    if (venue !== "gemini" && venue !== "bitstamp" && venue !== "kraken") throw new Error("Unknown market-data venue.");
    return { venue, pair: "USDC/USD",
      tradeId: Buffer.from(asBytes(id), "hex").toString(), observedAtMs: asInt(time), usdMicros: asInt(value) };
  });
  validateReportEvidence(reading.report, observations);
  return observations;
}

export async function buildUsdPublication(
  input: MarketInput, deployment: UsdPublisher, quote: LiveUsdQuote, current?: FxReading,
): Promise<BuiltTx> {
  const script = publisherScript(deployment, input.network);
  const oracle = publisherOracle(deployment, input.network);
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  if (signer.key !== deployment.owner) throw new Error("The configured wallet does not own this USD publisher.");
  const { report } = quote;
  if (current && report.observedAtMs <= current.report.observedAtMs) {
    throw new Error("The source has no newer observation to publish.");
  }
  if (report.expiresAtMs - report.observedAtMs > BigInt(deployment.maxAgeMs) ||
    report.expiresAtMs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid USD publication or source evidence.");
  }
  validateReportEvidence(report, quote.observations);
  const range = await validityAtTip(input, MAX_VALIDITY_MS, Number(report.expiresAtMs));
  if (quote.observations.some((trade) => trade.observedAtMs > BigInt(range.from))) {
    throw new Error("The chain tip has not reached the source timestamp yet.");
  }
  const datum = fxReportData(report, evidenceData(quote));
  const redeemer = (tx: { output: (label: string) => number }) => mConStr0([tx.output("fx")]);
  const parts: TxPart[] = [
    validity(range),
    guard.pubKey({ keyHash: signer.key }),
    output({
      label: "fx", address: oracle.address,
      value: { lovelace: current ? lovelace(current.utxo) : LOCKED_ADA, [oracle.policyId + MARKER]: 1n },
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
    parts.push(spend.pubKey({ utxo: seed }), mint.plutus({ script, assets: { [MARKER]: 1n }, redeemer: { data: redeemer } }));
  }
  return builder.build(parts, { payer: signer.wallet });
}
