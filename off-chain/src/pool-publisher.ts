import {
  type BuiltTx, type Data, guard, mConStr0, mConStr1, minCoin, mint, networkConfig,
  type NetworkInput, output, referenceInput, resolveScriptHash, scriptAddress,
  serializeAddressObj, spend, TxBuilder, type TxPart, type UTxO, validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, constructorOf, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { findFxOracle, type FxOracle, fxScriptHash } from "./fx.js";
import { activeSigner, hasAsset, lovelace, type MarketInput, validityAtTip } from "./ledger.js";
import { ADA, PRICE_SCALE } from "./pool.js";
import {
  NIGHT_ADA_POOL, SUNDAE_ADA_USDCX_POOL, type PoolReading, readNightAdaPool, readSundaeAdaUsdcxPool,
} from "./pool-source.js";

const MARKER = "4d50";
const DEPOSIT = 4_000_000n;
const WINDOW_MS = 900_000n;
const MAX_POINTS = 48;
const ADA_AGE_MS = 120_000;
const MAX_PUBLICATION_VALIDITY_MS = 120_000;
const TX_HASH = /^[0-9a-f]{64}$/;
const SCRIPT_HASH = /^[0-9a-f]{56}$/;
const ASSET_NAME = /^(?:[0-9a-f]{2}){1,32}$/;
const MAX_TIME = BigInt(Number.MAX_SAFE_INTEGER);

export const PREPROD_ADA_ORACLE: FxOracle = {
  address: "addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6",
  policyId: "01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6",
  tokenName: "4144",
  stableAsset: ADA,
  maxAgeMs: ADA_AGE_MS,
};

export type PublisherPair = "USDCx/USD" | "NIGHT/ADA";
type OutRef = UTxO["input"];
export type MarketPublisher = { network: string; owner: string; seed: OutRef; pair: PublisherPair; pool?: PoolIdentity };
export type MarketPublisherOracle = Pick<FxOracle, "address" | "policyId" | "tokenName" | "maxAgeMs"> & {
  pair: PublisherPair;
  scale: typeof PRICE_SCALE;
};
type PoolIdentity = { script: string; policy: string; name: string };
type PoolPoint = OutRef & { observedAtMs: bigint; baseReserve: bigint; quoteReserve: bigint };
type Report = { price: bigint; observedAtMs: bigint; expiresAtMs: bigint };
type PoolEvidence = {
  identity: PoolIdentity;
  price: bigint;
  observedAtMs: bigint;
  windowStartMs: bigint;
  windowEndMs: bigint;
  points: PoolPoint[];
};
type AdaEvidence = OutRef & { usdMicros: bigint; observedAtMs: bigint; expiresAtMs: bigint };
export type MarketEvidence = { pool: PoolEvidence; ada?: AdaEvidence };
export type MarketQuote = { report: Report; evidence: MarketEvidence; sourceValidFromMs: bigint };
export type MarketPublisherReading = Pick<MarketQuote, "report" | "evidence"> & { utxo: UTxO };
type ReadOptions = {
  now?: () => number;
  fetch?: typeof fetch;
  notAfterMs?: number;
  previousObservationMs?: bigint;
  minRemainingMs?: number;
};

const networkName = (network: NetworkInput) => typeof network === "string" ? network : network.name;
const earliest = (a: bigint, b: bigint) => a < b ? a : b;
const latest = (a: bigint, b: bigint) => a > b ? a : b;

function pairConfig(pair: PublisherPair) {
  switch (pair) {
    case "NIGHT/ADA": return { source: NIGHT_ADA_POOL, read: readNightAdaPool };
    case "USDCx/USD": return { source: SUNDAE_ADA_USDCX_POOL, read: readSundaeAdaUsdcxPool };
    default: throw new Error("Unknown market publisher pair.");
  }
}

function poolIdentity(pair: PublisherPair): PoolIdentity {
  const { source } = pairConfig(pair);
  if (source.protocol === "sundae-v3") return { script: source.policyId, policy: source.policyId, name: source.tokenName };
  return { script: source.poolScriptHash, policy: source.authPolicy, name: source.lpName };
}

const samePool = (a: PoolIdentity, b: PoolIdentity) => a.script === b.script && a.policy === b.policy && a.name === b.name;
const validRef = (ref: OutRef | undefined) =>
  Boolean(ref && TX_HASH.test(ref.txHash) && Number.isSafeInteger(ref.outputIndex) && ref.outputIndex >= 0);
const sameRef = (a: OutRef, b: OutRef) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const referenceData = (ref: OutRef): Data => mConStr0([ref.txHash, ref.outputIndex]);
const identityData = ({ script, policy, name }: PoolIdentity): Data => mConStr0([script, policy, name]);

function marketScript(deployment: MarketPublisher, network: NetworkInput) {
  const { pair, owner, seed } = deployment;
  if (deployment.network !== networkName(network) || !SCRIPT_HASH.test(owner) || !validRef(seed)) {
    throw new Error("Invalid market publisher deployment or network.");
  }
  const pinnedPool = poolIdentity(pair);
  if (deployment.pool && !samePool(deployment.pool, pinnedPool)) throw new Error("The publisher is pinned to another pool.");
  const source = identityData(pinnedPool);
  const market = pair === "USDCx/USD" ? mConStr0([source, PREPROD_ADA_ORACLE.policyId]) : mConStr1([source]);
  return scriptFromBlueprint("market_feed.market_feed.mint", [
    owner, referenceData(seed), market, pairConfig(pair).source.maxAgeMs,
  ]);
}

export async function createMarketPublisher(input: MarketInput, pair: PublisherPair): Promise<MarketPublisher> {
  pairConfig(pair);
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const chosen = (await builder.readPayer(signer.wallet)).utxos[0];
  if (!chosen) throw new Error("Fund the market publisher wallet before initializing its feed.");
  return { network: networkName(input.network), owner: signer.key,
    seed: { txHash: chosen.txHash, outputIndex: chosen.outputIndex }, pair, pool: poolIdentity(pair) };
}

export function marketPublisherOracle(deployment: MarketPublisher, network: NetworkInput): MarketPublisherOracle {
  const script = marketScript(deployment, network);
  const policyId = resolveScriptHash(script.code, script.version);
  return {
    address: serializeAddressObj(scriptAddress(policyId), networkConfig(network).networkId),
    policyId, tokenName: MARKER, maxAgeMs: pairConfig(deployment.pair).source.maxAgeMs,
    pair: deployment.pair, scale: PRICE_SCALE,
  };
}

function validatePool(pool: PoolEvidence, pair: PublisherPair) {
  if (!samePool(pool.identity, poolIdentity(pair)) || pool.windowStartMs <= 0n ||
    pool.windowEndMs - pool.windowStartMs !== WINDOW_MS || pool.observedAtMs !== pool.windowEndMs ||
    pool.points.length < 3 || pool.points.length > MAX_POINTS ||
    pool.points[0].observedAtMs > pool.windowStartMs || pool.points.at(-1)!.observedAtMs !== pool.windowEndMs) {
    throw new Error("Invalid pinned pool or complete 15-minute TWAP evidence.");
  }
  const changes = new Set<bigint>();
  let cumulative = 0n;
  for (const [index, point] of pool.points.entries()) {
    if (!validRef(point) || point.observedAtMs <= 0n || point.baseReserve <= 0n || point.quoteReserve <= 0n) {
      throw new Error("Invalid pool reserve evidence.");
    }
    const next = pool.points[index + 1];
    if (!next) break;
    const elapsed = next.observedAtMs - point.observedAtMs;
    if (elapsed < 0n || elapsed > WINDOW_MS) throw new Error("Pool TWAP observations are out of order or too far apart.");
    const duration = latest(0n, next.observedAtMs - latest(pool.windowStartMs, point.observedAtMs));
    cumulative += (point.quoteReserve * PRICE_SCALE / point.baseReserve) * duration;
    if (next.observedAtMs > pool.windowStartMs &&
      (next.quoteReserve !== point.quoteReserve || next.baseReserve !== point.baseReserve)) changes.add(next.observedAtMs);
  }
  if (changes.size < 2 || pool.price <= 0n || pool.price !== cumulative / WINDOW_MS) {
    throw new Error("The signed pool price does not match the time-weighted reserve evidence.");
  }
}

function calculateReport(pair: PublisherPair, evidence: MarketEvidence): Report {
  const { pool, ada } = evidence;
  validatePool(pool, pair);
  const poolExpiry = pool.observedAtMs + BigInt(pairConfig(pair).source.maxAgeMs);
  let report: Report;
  if (pair === "USDCx/USD") {
    if (!ada || !validRef(ada) || ada.usdMicros <= 0n ||
      ada.observedAtMs <= 0n || ada.expiresAtMs <= ada.observedAtMs ||
      ada.expiresAtMs > ada.observedAtMs + BigInt(ADA_AGE_MS)) {
      throw new Error("USDCx/USD requires timely pinned ADA/USD evidence.");
    }
    report = {
      price: ada.usdMicros * 1_000_000n * PRICE_SCALE / pool.price,
      observedAtMs: latest(ada.observedAtMs, pool.observedAtMs),
      expiresAtMs: earliest(poolExpiry, ada.expiresAtMs),
    };
  } else {
    if (ada) throw new Error("NIGHT/ADA accepts only its Mainnet pool evidence.");
    report = { price: pool.price, observedAtMs: pool.observedAtMs, expiresAtMs: poolExpiry };
  }
  if (report.price <= 0n || report.expiresAtMs <= report.observedAtMs || report.expiresAtMs > MAX_TIME) {
    throw new Error("The market sources do not have a common valid price interval.");
  }
  return report;
}

async function pinnedAda(input: Pick<MarketInput, "provider" | "network">) {
  if (networkName(input.network) !== "preprod" || fxScriptHash(PREPROD_ADA_ORACLE, input.network) !== PREPROD_ADA_ORACLE.policyId) {
    throw new Error("The USDCx/USD publisher uses the public Dwelt ADA/USD oracle on Cardano Preprod.");
  }
  const reading = await findFxOracle(input.provider, PREPROD_ADA_ORACLE);
  if (!reading || reading.utxo.output.scriptRef || reading.utxo.output.scriptHash) {
    throw new Error("The authenticated Preprod ADA/USD report is unavailable.");
  }
  const { stableUsdMicros, observedAtMs, expiresAtMs } = reading.report;
  const [generic] = fieldsOf(decodeData(reading.utxo.output.plutusData!), 0, 1);
  const [values] = fieldsOf(generic, 2, 1);
  const precision = values.map?.filter(({ k }) => k.int !== undefined && asInt(k) === 3n);
  if (precision?.length !== 1 || asInt(precision[0].v) !== 6n) {
    throw new Error("The authenticated ADA/USD report does not declare microdollar precision.");
  }
  const proof: AdaEvidence = { ...reading.utxo.input, usdMicros: stableUsdMicros, observedAtMs,
    expiresAtMs: earliest(expiresAtMs, observedAtMs + BigInt(ADA_AGE_MS)) };
  return { utxo: reading.utxo, proof };
}

function poolEvidence(pair: PublisherPair, pool: PoolReading): PoolEvidence {
  return { identity: poolIdentity(pair), price: pool.price, observedAtMs: pool.observedAtMs,
    windowStartMs: pool.windowStartMs, windowEndMs: pool.windowEndMs,
    points: pool.observations.filter(({ observedAtMs }) => observedAtMs <= pool.windowEndMs)
      .map(({ txHash, outputIndex, observedAtMs, baseReserve, quoteReserve }) =>
        ({ txHash, outputIndex, observedAtMs, baseReserve, quoteReserve })),
  };
}

export async function readMarketQuote(
  input: Pick<MarketInput, "provider" | "network">, pair: PublisherPair,
  { now = Date.now, fetch, notAfterMs, minRemainingMs = 0 }: ReadOptions = {},
): Promise<MarketQuote> {
  const { read } = pairConfig(pair);
  const [pool, ada] = await Promise.all([read({ now, fetch }), pair === "USDCx/USD" ? pinnedAda(input) : undefined]);
  const evidence = { pool: poolEvidence(pair, pool), ...ada && { ada: ada.proof } };
  const report = calculateReport(pair, evidence);
  const checkedAt = now();
  if (report.observedAtMs > BigInt(notAfterMs ?? checkedAt)) {
    throw new Error("The Preprod chain has not reached the latest market observation.");
  }
  if (report.expiresAtMs <= BigInt(checkedAt + minRemainingMs)) {
    throw new Error("The market observations are expired or leave too little time to confirm a publication.");
  }
  return { report, evidence, sourceValidFromMs: report.observedAtMs };
}

function reportData({ report, evidence }: Pick<MarketQuote, "report" | "evidence">): Data {
  const { pool, ada } = evidence;
  return mConStr0([
    report.price, report.observedAtMs, report.expiresAtMs,
    mConStr0([
      identityData(pool.identity), pool.price, pool.observedAtMs, pool.windowStartMs, pool.windowEndMs,
      pool.points.map((point) => mConStr0([
        referenceData(point), point.observedAtMs, point.baseReserve, point.quoteReserve,
      ])),
    ]),
    ada ? mConStr0([mConStr0([referenceData(ada), ada.usdMicros, ada.observedAtMs, ada.expiresAtMs])]) : mConStr1([]),
  ]);
}

function decodeRef(data: PlutusData): OutRef {
  const [hash, index] = fieldsOf(data, 0, 2);
  const ref = { txHash: asBytes(hash), outputIndex: Number(asInt(index)) };
  if (!validRef(ref)) throw new Error("Invalid market evidence output reference.");
  return ref;
}

function parseReport(utxo: UTxO, pair: PublisherPair) {
  if (!utxo.output.plutusData) throw new Error("The market report is missing its inline datum.");
  const [price, observed, expires, poolData, adaData] = fieldsOf(decodeData(utxo.output.plutusData), 0, 5);
  const [identity, poolPrice, poolObserved, start, end, points] = fieldsOf(poolData, 0, 6);
  const [script, policy, name] = fieldsOf(identity, 0, 3);
  const marker = { script: asBytes(script), policy: asBytes(policy), name: asBytes(name) };
  if (!SCRIPT_HASH.test(marker.script) || !SCRIPT_HASH.test(marker.policy) ||
    !ASSET_NAME.test(marker.name) || !points.list || points.list.length > MAX_POINTS) {
    throw new Error("Invalid market pool identity or evidence list.");
  }
  const pool: PoolEvidence = { identity: marker, price: asInt(poolPrice), observedAtMs: asInt(poolObserved),
    windowStartMs: asInt(start), windowEndMs: asInt(end),
    points: points.list.map((point) => {
      const [ref, time, base, quote] = fieldsOf(point, 0, 4);
      return { ...decodeRef(ref), observedAtMs: asInt(time), baseReserve: asInt(base), quoteReserve: asInt(quote) };
    }) };
  const evidence: MarketEvidence = { pool };
  if (constructorOf(adaData) === 0) {
    const [proof] = fieldsOf(adaData, 0, 1);
    const [ref, value, time, expiry] = fieldsOf(proof, 0, 4);
    evidence.ada = { ...decodeRef(ref), usdMicros: asInt(value), observedAtMs: asInt(time), expiresAtMs: asInt(expiry) };
  } else {
    fieldsOf(adaData, 1, 0);
  }
  const report = { price: asInt(price), observedAtMs: asInt(observed), expiresAtMs: asInt(expires) };
  assertReport(report, calculateReport(pair, evidence));
  return { utxo, report, evidence };
}

function assertReport(actual: Report, expected: Report) {
  if (actual.price !== expected.price || actual.observedAtMs !== expected.observedAtMs || actual.expiresAtMs !== expected.expiresAtMs) {
    throw new Error("The market report differs from its signed price and timestamp evidence.");
  }
}

function authentic(utxo: UTxO, oracle: MarketPublisherOracle) {
  const { output } = utxo;
  return output.address === oracle.address && !output.scriptRef && !output.scriptHash &&
    output.amount.length === 2 && lovelace(utxo) > 0n && hasAsset(utxo, oracle.policyId + oracle.tokenName);
}

export async function findMarketPublisher(
  provider: MarketInput["provider"], oracle: MarketPublisherOracle,
): Promise<MarketPublisherReading | undefined> {
  const candidates = await provider.fetchAddressUTxOs(oracle.address, oracle.policyId + oracle.tokenName);
  if (candidates.length === 0) return;
  const matches = candidates.filter((utxo) => authentic(utxo, oracle));
  if (matches.length !== 1) throw new Error("Expected exactly one authentic market publisher output.");
  return parseReport(matches[0], oracle.pair);
}

export function readMarketPublisherEvidence(reading: MarketPublisherReading): MarketEvidence {
  return reading.evidence;
}

export function marketQuoteAdvances(current: MarketPublisherReading, quote: MarketQuote): boolean {
  const { evidence: previous } = current;
  const { evidence: next } = quote;
  const oldPool = previous.pool.observedAtMs;
  const newPool = next.pool.observedAtMs;
  const oldAda = previous.ada?.observedAtMs;
  const newAda = next.ada?.observedAtMs;
  if (oldAda !== undefined && newAda !== undefined) {
    return newPool >= oldPool && newAda >= oldAda && (newPool > oldPool || newAda > oldAda);
  }
  return oldAda === newAda && newPool > oldPool;
}

export async function buildMarketPublication(
  input: MarketInput, deployment: MarketPublisher, quote: MarketQuote, current?: MarketPublisherReading,
): Promise<BuiltTx> {
  const { pair } = deployment;
  const script = marketScript(deployment, input.network);
  const oracle = marketPublisherOracle(deployment, input.network);
  const { report, evidence } = quote;
  assertReport(report, calculateReport(pair, evidence));
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  if (signer.key !== deployment.owner) throw new Error("The wallet does not own this market publisher.");
  if (current) {
    if (!authentic(current.utxo, oracle)) throw new Error("The current output does not belong to this market publisher.");
    const confirmed = parseReport(current.utxo, pair);
    if (!marketQuoteAdvances(confirmed, quote)) throw new Error("The sources have no newer observation to publish.");
  }

  const ada = pair === "USDCx/USD" ? await pinnedAda(input) : undefined;
  if (ada && (!evidence.ada || !sameRef(evidence.ada, ada.proof) ||
    evidence.ada.usdMicros !== ada.proof.usdMicros || evidence.ada.observedAtMs !== ada.proof.observedAtMs ||
    evidence.ada.expiresAtMs !== ada.proof.expiresAtMs)) {
    throw new Error("The pinned ADA/USD report changed before the market publication was built.");
  }
  const range = await validityAtTip(input, MAX_PUBLICATION_VALIDITY_MS, Number(report.expiresAtMs));
  if (BigInt(range.from) < report.observedAtMs) throw new Error("The chain tip has not reached the market observation.");
  const markerUnit = oracle.policyId + MARKER;
  const datum = { type: "inline" as const, data: reportData(quote) };
  const value = (amount: bigint) => ({ lovelace: amount, [markerUnit]: 1n });
  const locked = current ? lovelace(current.utxo) : DEPOSIT;
  const reportOutput = (amount: bigint) => output({ label: "market", address: oracle.address, value: value(amount), datum });
  const minDeposit = minCoin(reportOutput(locked), await input.provider.fetchProtocolParameters(Number.NaN));
  const redeemer = (tx: { output: (label: string) => number }) => mConStr0([tx.output("market")]);
  const parts: TxPart[] = [validity(range), guard.pubKey({ keyHash: signer.key }), reportOutput(latest(locked, minDeposit))];
  if (ada) parts.push(referenceInput({ utxo: ada.utxo }));
  if (current) {
    parts.push(spend.plutus({ utxo: current.utxo, script, redeemer: { data: redeemer } }));
  } else {
    const payer = await builder.readPayer(signer.wallet);
    const seed = payer.utxos.find((utxo) => sameRef(utxo, deployment.seed));
    if (!seed) throw new Error("The publisher seed output is spent or unavailable.");
    parts.push(spend.pubKey({ utxo: seed }), mint.plutus({ script, assets: { [MARKER]: 1n }, redeemer: { data: redeemer } }));
  }
  return builder.build(parts, { payer: signer.wallet });
}
