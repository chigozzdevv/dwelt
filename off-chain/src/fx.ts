import {
  type BuiltTx,
  CIP68_100,
  type Data,
  deserializeAddress,
  guard,
  type IFetcher,
  mConStr0,
  mConStr2,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asInt, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { activeSigner, chainTime, hasAsset, lovelace, type MarketInput, validityAtTip } from "./ledger.js";
import { type AssetId, sameAsset } from "./pool.js";

const MARKER = "4658";
const FIXTURE_TTL_MS = 120_000;

export type FxOracle = {
  address: string;
  policyId: string;
  tokenName: string;
  stableAsset: AssetId;
  maxAgeMs: number;
};

export type FixtureFx = { owner: string; seed: { txHash: string; outputIndex: number } };
export type FxReport = { stableUsdMicros: bigint; observedAtMs: bigint; expiresAtMs: bigint };
export type FxStatus = "live" | "missing" | "stale" | "future" | "expired";
export type FxReading = { utxo: UTxO; report: FxReport };

export function fxScriptHash(oracle: FxOracle, network: NetworkInput): string {
  if (!/^[0-9a-f]{56}$/.test(oracle.policyId) || !/^(?:[0-9a-f]{2}){0,32}$/.test(oracle.tokenName) ||
    !Number.isSafeInteger(oracle.maxAgeMs) || oracle.maxAgeMs <= 0) {
    throw new Error("Invalid stable/USD oracle policy, token name, or maximum age.");
  }
  const { scriptHash } = deserializeAddress(oracle.address);
  if (!scriptHash || serializeAddressObj(scriptAddress(scriptHash), networkConfig(network).networkId) !== oracle.address) {
    throw new Error("The stable/USD oracle needs the exact enterprise script address on this network.");
  }
  return scriptHash;
}

export function decodeFxReport(cbor: string): FxReport {
  const [generic] = fieldsOf(decodeData(cbor), 0, 1);
  const [priceMap] = fieldsOf(generic, 2, 1);
  const entries = (priceMap as PlutusData & { map?: { k: PlutusData; v: PlutusData }[] }).map;
  if (!Array.isArray(entries)) throw new Error("Invalid stable/USD price map.");
  const values = new Map<bigint, bigint>();
  for (const { k, v } of entries) {
    if (k?.int === undefined) continue;
    const key = asInt(k);
    if (key < 0n || key > 3n) continue;
    if (values.has(key)) throw new Error("Duplicate stable/USD price field.");
    values.set(key, asInt(v));
  }
  const stableUsdMicros = values.get(0n);
  const observedAtMs = values.get(1n);
  const expiresAtMs = values.get(2n);
  if (stableUsdMicros === undefined || observedAtMs === undefined || expiresAtMs === undefined ||
    stableUsdMicros <= 0n || observedAtMs < 0n || expiresAtMs <= observedAtMs ||
    expiresAtMs > BigInt(Number.MAX_SAFE_INTEGER) || (values.has(3n) && values.get(3n) !== 6n)) {
    throw new Error("Invalid stable/USD price, precision, or validity timestamps.");
  }
  return { stableUsdMicros, observedAtMs, expiresAtMs };
}

export function fxReportData(report: FxReport, evidence?: Data): Data {
  const fields = new Map<Data, Data>([
    [0, report.stableUsdMicros], [1, report.observedAtMs], [2, report.expiresAtMs], [3, 6],
  ]);
  if (evidence !== undefined) fields.set(4, evidence);
  return mConStr0([mConStr2([fields])]);
}

export function fxReportStatus<T extends Pick<FxReport, "observedAtMs" | "expiresAtMs">>(
  report: T, maxAgeMs: number, lower: bigint, upper?: bigint,
): FxStatus {
  if (report.observedAtMs > lower) return "future";
  if (upper === undefined ? report.expiresAtMs <= lower : report.expiresAtMs < upper) return "expired";
  if ((upper ?? lower) - report.observedAtMs > BigInt(maxAgeMs)) return "stale";
  return "live";
}

export async function findFxOracle(
  provider: IFetcher,
  oracle: Pick<FxOracle, "address" | "policyId" | "tokenName">,
): Promise<FxReading | undefined> {
  const unit = oracle.policyId + oracle.tokenName;
  const utxos = await provider.fetchAddressUTxOs(oracle.address, unit);
  if (utxos.length === 0) return undefined;
  const matches = utxos.filter((candidate) => candidate.output.address === oracle.address &&
    candidate.output.amount.length === 2 && lovelace(candidate) > 0n && hasAsset(candidate, unit));
  if (matches.length !== 1 || !matches[0].output.plutusData) {
    throw new Error("Expected one inline stable/USD oracle output holding the configured singleton token.");
  }
  return { utxo: matches[0], report: decodeFxReport(matches[0].output.plutusData) };
}

async function currentFx(provider: IFetcher, oracle: Pick<FxOracle, "address" | "policyId" | "tokenName">): Promise<FxReading> {
  const reading = await findFxOracle(provider, oracle);
  if (!reading) throw new Error("The configured stable/USD oracle output is missing.");
  return reading;
}

export async function readFxOracle(provider: IFetcher, oracle: FxOracle): Promise<FxReading> {
  return currentFx(provider, oracle);
}

export async function validateFxOracle(
  input: Pick<MarketInput, "network" | "provider">,
  oracle: FxOracle,
  stableAsset: AssetId,
): Promise<FxReading> {
  fxScriptHash(oracle, input.network);
  if (stableAsset.policyId === "" || !oracle.stableAsset || !sameAsset(stableAsset, oracle.stableAsset)) {
    throw new Error("The stable/USD feed must attest to the exact pool quote asset.");
  }
  const [reading, asset, now] = await Promise.all([
    currentFx(input.provider, oracle),
    input.provider.get(`assets/${oracle.policyId}${oracle.tokenName}`),
    chainTime(input.provider),
  ]);
  if (String(asset?.quantity) !== "1") throw new Error("The configured stable/USD asset has to be a singleton.");
  const status = fxReportStatus(reading.report, oracle.maxAgeMs, BigInt(now));
  if (status !== "live") throw new Error(`The configured stable/USD report is ${status}.`);
  return reading;
}

function fixtureScript(fixture: FixtureFx) {
  return scriptFromBlueprint("fixture_fx.mint", [fixture.owner, mConStr0([fixture.seed.txHash, fixture.seed.outputIndex])]);
}

function assertFixtureNetwork(network: NetworkInput): void {
  if (typeof network === "string" || network.name !== "devnet" || network.networkId !== 0) {
    throw new Error("The simulated stable/USD oracle can only run on the local devnet.");
  }
}

async function fixtureReport(input: MarketInput, priceMicros: bigint, ttlMs: number) {
  if (priceMicros <= 0n || !Number.isSafeInteger(ttlMs) || ttlMs < 4_000 || ttlMs > 3_600_000) {
    throw new Error("Simulated stable/USD prices must be positive with a lifetime of 4 seconds to 1 hour.");
  }
  const range = await validityAtTip(input, Math.min(20_000, Math.floor(ttlMs / 2)));
  const report: FxReport = {
    stableUsdMicros: priceMicros,
    observedAtMs: BigInt(range.from),
    expiresAtMs: BigInt(range.from) + BigInt(ttlMs),
  };
  return { range, report };
}

export async function bootstrapFixtureFx(
  input: MarketInput, config: { stableAsset: AssetId; priceMicros: bigint; ttlMs?: number },
): Promise<{ built: BuiltTx; fixture: FixtureFx; oracle: Omit<FxOracle, "maxAgeMs"> }> {
  assertFixtureNetwork(input.network);
  if (!config.stableAsset.policyId) throw new Error("The fixture FX report must be bound to the fixture stable token.");
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const seed = (await builder.readPayer(signer.wallet)).utxos[0];
  if (!seed) throw new Error("Fund the fixture FX owner before issuing the singleton token.");
  const fixture = { owner: signer.key, seed: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
  const script = fixtureScript(fixture);
  const policyId = resolveScriptHash(script.code, script.version);
  const address = builder.scriptAddress(script);
  const oracle = { address, policyId, tokenName: MARKER, stableAsset: config.stableAsset };
  const { range, report } = await fixtureReport(input, config.priceMicros, config.ttlMs ?? FIXTURE_TTL_MS);
  const built = await builder.build([
    validity(range), spend.pubKey({ utxo: seed }), guard.pubKey({ keyHash: signer.key }),
    mint.plutus({ script, assets: { [MARKER]: 1n }, redeemer: { data: (tx) => mConStr0([tx.output("fx")]) } }),
    output({ label: "fx", address, value: { lovelace: 3_000_000n, [policyId + MARKER]: 1n },
      datum: { type: "inline", data: fxReportData(report) } }),
  ], { payer: signer.wallet });
  return { built, fixture, oracle };
}

export async function updateFixtureFx(
  input: MarketInput, fixture: FixtureFx, priceMicros: bigint, ttlMs = FIXTURE_TTL_MS,
): Promise<BuiltTx> {
  assertFixtureNetwork(input.network);
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  if (signer.key !== fixture.owner) throw new Error("Only the fixture FX owner may update the report.");
  const script = fixtureScript(fixture);
  const policyId = resolveScriptHash(script.code, script.version);
  const address = builder.scriptAddress(script);
  const { utxo, report: previous } = await currentFx(input.provider, { address, policyId, tokenName: MARKER });
  const { range, report } = await fixtureReport(input, priceMicros, ttlMs);
  if (previous.observedAtMs >= report.observedAtMs) throw new Error("Wait for the next block to update the fixture FX report.");
  return builder.build([
    validity(range), guard.pubKey({ keyHash: signer.key }),
    spend.plutus({ utxo, script, redeemer: { data: (tx) => mConStr0([tx.output("fx")]) } }),
    output({ label: "fx", address, value: { lovelace: lovelace(utxo), [policyId + MARKER]: 1n },
      datum: { type: "inline", data: fxReportData(report) } }),
  ], { payer: signer.wallet });
}

function metadataEntry(data: PlutusData | undefined, key: string): PlutusData | undefined {
  const entries = data?.map?.filter(({ k }) => k.bytes === key);
  if (entries && entries.length > 1) throw new Error("Ambiguous CIP-68 stable asset metadata.");
  return entries?.[0]?.v;
}

function metadataDecimals(cbor: string, stableAsset: AssetId): bigint {
  const datum = decodeData(cbor);
  const fieldCount = datum.fields?.length;
  // The Preprod tUSDM reference uses the original two-field FT layout.
  if (fieldCount !== 2 && fieldCount !== 3) throw new Error("Invalid CIP-68 stable asset datum.");
  const [metadata, version] = fieldsOf(datum, 0, fieldCount);
  const schemaVersion = asInt(version);
  const nested = metadataEntry(metadata, "373231"); // UTF-8 "721"
  if (schemaVersion < 1n || schemaVersion > 4n || (nested && schemaVersion !== 4n)) {
    throw new Error("Unsupported CIP-68 stable asset metadata version.");
  }
  const selected = nested ? metadataEntry(
    metadataEntry(nested, stableAsset.policyId), stableAsset.tokenName.slice(8),
  ) : metadata;
  const decimals = metadataEntry(selected, "646563696d616c73"); // UTF-8 "decimals"
  if (decimals?.int === undefined) throw new Error("Unknown CIP-68 stable asset decimals.");
  return asInt(decimals);
}

export async function verifyStableDecimals(
  provider: Pick<IFetcher, "get" | "fetchAssetAddresses" | "fetchAddressUTxOs">,
  stableAsset: AssetId,
): Promise<void> {
  const { policyId, tokenName } = stableAsset;
  if (!/^[0-9a-f]{56}$/.test(policyId) || !/^(?:[0-9a-f]{2}){0,32}$/.test(tokenName)) {
    throw new Error("Expected an exact native asset policy and token name for the stable quote.");
  }

  // CIP-68 labels: 222 (NFT), 333 (FT), and 444 (rich FT).
  if (!/^(?:000de140|0014df10|001bc280)/.test(tokenName)) {
    const unit = policyId + tokenName;
    const asset = await provider.get(`assets/${unit}`).catch(() => undefined);
    if (asset?.asset !== unit || asset.metadata?.decimals !== 6) {
      throw new Error("The token registry must declare six decimals for the exact stable asset.");
    }
    return;
  }

  const referenceUnit = policyId + CIP68_100(tokenName.slice(8));
  const [asset, holders] = await Promise.all([
    provider.get(`assets/${referenceUnit}`).catch(() => undefined),
    provider.fetchAssetAddresses(referenceUnit).catch(() => []),
  ]);
  if (asset?.asset !== referenceUnit || String(asset.quantity) !== "1" ||
    holders.length !== 1 || holders[0].quantity !== "1") {
    throw new Error("Expected the matching CIP-68 stable asset reference to be a singleton.");
  }
  const { address } = holders[0];
  const outputs = await provider.fetchAddressUTxOs(address, referenceUnit).catch(() => []);
  const matches = outputs.filter(({ output }) => output.address === address &&
    output.amount.some(({ unit }) => unit === referenceUnit));
  if (matches.length !== 1 || !hasAsset(matches[0], referenceUnit) || !matches[0].output.plutusData) {
    throw new Error("Expected one matching CIP-68 stable asset reference output with inline metadata.");
  }
  if (metadataDecimals(matches[0].output.plutusData, stableAsset) !== 6n) {
    throw new Error("The CIP-68 stable asset metadata must declare six decimals.");
  }
}
