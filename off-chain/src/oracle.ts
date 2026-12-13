import {
  type BuiltTx,
  core,
  type Data,
  deserializeAddress,
  type IFetcher,
  mConStr0,
  mint,
  networkConfig,
  output,
  outputOf,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  slotToBeginUnixTime,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { activityData, consensus, readActivity, type SourceReading, track } from "./aggregation.js";
import { type Aggregation, readPools, rulesData, rulesFor } from "./reserves.js";
import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { type FxOracle, fxReportStatus, readFxOracle } from "./fx.js";
import type { DirectPriceReading } from "./direct-oracle.js";
import { chainTime, hasAsset, lendingValidity, lovelace, type MarketInput, outRef, type Validity, validityAtTip } from "./ledger.js";
import { type AssetId, assetData, decodeAsset, type FixtureDeployment, poolSample, type PoolSource, poolSourceData,
  PRICE_SCALE, readPool, sameAsset, samplePoolReserves } from "./pool.js";
import { anchorOk, costToMove, type MarketPricing, readUsdPrice, stablePriceToUsd, type UsdConfig, type UsdReading } from "./pricing.js";
import { type DweltParams, readSettings, settingsRefFor, type SettingsDeployment } from "./settings.js";

export type MarketConfig = { windowMs: number; maxStalenessMs: number; warmup: number };
export type FeedConfig = {
  aggregation?: Aggregation;
  maxStalenessMs?: number;
  settings: SettingsDeployment;
  source: PoolSource;
  poolAddress: string;
};
export type PoolMarketDeployment = FeedConfig & MarketConfig & {
  kind?: "pool";
  network?: string;
  feedVersion?: "native";
  feedName: string;
  baseSymbol: string;
  baseDecimals: number;
  quoteSymbol?: string;
  quoteDecimals?: number;
  fixture?: FixtureDeployment;
  usd?: UsdConfig;
};
export type NativeFeedDeployment = Omit<PoolMarketDeployment, "network" | "feedVersion" | "usd"> & {
  network: string;
  feedVersion: "native";
  registrationSeed?: UTxO["input"];
};
export type NativeFeedConfig = Omit<NativeFeedDeployment, "feedName" | "feedVersion" | "network" | "registrationSeed">;
export type PoolComparison = Pick<FeedConfig, "poolAddress" | "source"> & {
  quoteSymbol: string;
  quoteDecimals: number;
};
export type DirectMarketDeployment = {
  kind: "direct";
  network?: string;
  baseSymbol: "ADA";
  baseDecimals: 6;
  feed: FxOracle;
  comparison?: PoolComparison;
};
export type MarketDeployment = PoolMarketDeployment | DirectMarketDeployment;
export function isDirectMarket(market: MarketDeployment): market is DirectMarketDeployment {
  return market.kind === "direct";
}
export type Checkpoint = { time: bigint; cumulative: bigint };
export type FeedDatum = {
  base: AssetId;
  quote: AssetId;
  price: bigint;
  lastObservationMs: bigint;
  lastObservationUpperMs: bigint;
  observations: bigint;
  cumulative: bigint;
  pendingPrice: bigint;
  depth: bigint;
  checkpoints: Checkpoint[];
};
export type NativePriceReading = {
  twap: bigint;
  confirmed: bigint;
  depth: bigint;
  asOfMs: bigint;
  confirmations: bigint;
  effectiveWindowMs: bigint;
  base: AssetId;
  quote: AssetId;
};
export type PoolPriceReading = {
  kind?: "pool";
  status: "live" | "paused" | "warming" | "stale" | "thin" | "suspended";
  sources?: SourceReading[];
  price: bigint;
  twap: bigint | null;
  depth: bigint;
  minDepth?: number;
  asOfMs: bigint;
  lastObservationMs: bigint;
  lastObservationUpperMs: bigint;
  nextObservationMs: bigint;
  observations: bigint;
  checkpoints: Checkpoint[];
  windowMs: bigint;
  effectiveWindowMs?: bigint | null;
  pendingPrice?: bigint;
  nativeReading?: NativePriceReading;
  costToMove?: { fivePercent: bigint; tenPercent: bigint };
  spot: bigint | null;
  latestPoolOutRef?: string;
  feedOutRef: string;
  poolOutRef?: string;
  changedAfter?: bigint;
  usd?: UsdReading;
};
export type PriceReading = PoolPriceReading | DirectPriceReading;

export type PriceProof = {
  price: bigint;
  scale: bigint;
  range: Validity;
  pool: {
    outRef: string;
    address: string;
    confirmedAtMs: bigint;
    base: AssetId;
    quote: AssetId;
    baseReserve: bigint;
    quoteReserve: bigint;
    spot: bigint;
  };
  feed: {
    outRef: string;
    observedAtMs: bigint;
    observationUpperMs: bigint;
    changedAfterMs: bigint;
    expiresAtMs: bigint;
    twap: bigint;
  };
  fx: {
    outRef: string;
    stableUsdMicros: bigint;
    observedAtMs: bigint;
    reportedExpiresAtMs: bigint;
    expiresAtMs: bigint;
  };
};

type Sample = { price: bigint; depth: bigint };
type FeedVersion = "legacy" | "native" | "tracked";
type PoolRef = UTxO["input"];
type Tracked = { poolRef: PoolRef; changedAfter: bigint };
export type PoolFeedState = {
  utxo: UTxO; datum: FeedDatum; poolRef?: PoolRef; changedAfter?: bigint;
  activity?: ReturnType<typeof readActivity>;
};

function feedData(datum: FeedDatum): Data {
  return mConStr0([
    assetData(datum.base), assetData(datum.quote), datum.price, datum.lastObservationMs,
    datum.lastObservationUpperMs, datum.observations, datum.cumulative, datum.pendingPrice,
    datum.depth, datum.checkpoints.map((point) => mConStr0([point.time, point.cumulative])),
  ]);
}

export function decodeFeed(cbor: string): FeedDatum {
  return decodeFeedData(decodeData(cbor));
}

function decodeFeedData(data: PlutusData): FeedDatum {
  const [base, quote, price, lower, upper, confirmations, cumulative, pending, depth, checkpoints] =
    fieldsOf(data, 0, 10);
  if (!Array.isArray(checkpoints.list)) throw new Error("The feed has no checkpoint list.");
  return {
    base: decodeAsset(base), quote: decodeAsset(quote), price: asInt(price),
    lastObservationMs: asInt(lower), lastObservationUpperMs: asInt(upper),
    observations: asInt(confirmations), cumulative: asInt(cumulative), pendingPrice: asInt(pending),
    depth: asInt(depth), checkpoints: checkpoints.list.map((point) => {
      const [time, total] = fieldsOf(point, 0, 2);
      return { time: asInt(time), cumulative: asInt(total) };
    }),
  };
}

function trackedData(datum: FeedDatum, pool: PoolRef, changedAfter: bigint): Data {
  return mConStr0([feedData(datum), mConStr0([pool.txHash, pool.outputIndex]), changedAfter]);
}

export function decodeTrackedFeed(cbor: string): { datum: FeedDatum } & Tracked {
  const [inner, ref, changed] = fieldsOf(decodeData(cbor), 0, 3);
  const [hash, index] = fieldsOf(ref, 0, 2);
  const datum = decodeFeedData(inner);
  const poolRef = { txHash: asBytes(hash), outputIndex: Number(asInt(index)) };
  const changedAfter = asInt(changed);
  if (!/^[\da-f]{64}$/.test(poolRef.txHash) || !Number.isSafeInteger(poolRef.outputIndex) ||
    poolRef.outputIndex < 0 || changedAfter < 0n || changedAfter > datum.lastObservationMs) {
    throw new Error("Invalid tracked pool reference or observed change time.");
  }
  return { datum, poolRef, changedAfter };
}

function trackedSourceChanged(tracked: Tracked, pool: PoolRef, before: FeedDatum, sample: Sample): boolean {
  return (tracked.poolRef.txHash !== pool.txHash || tracked.poolRef.outputIndex !== pool.outputIndex) &&
    (before.pendingPrice !== sample.price || before.depth !== sample.depth);
}

export function initialFeed(source: Pick<PoolSource, "base" | "quote">, sample: Sample, range: Validity): FeedDatum {
  const time = BigInt(range.from);
  return {
    base: source.base, quote: source.quote, price: sample.price, lastObservationMs: time,
    lastObservationUpperMs: BigInt(range.until), observations: 0n, cumulative: 0n,
    pendingPrice: sample.price, depth: sample.depth, checkpoints: [{ time, cumulative: 0n }],
  };
}

export function applySample(
  datum: FeedDatum, sample: Sample, range: Validity, params: DweltParams, version: "legacy" | "native" = "legacy",
): FeedDatum {
  const time = BigInt(range.from);
  const elapsed = time - datum.lastObservationMs;
  const period = BigInt(params.minGapMs) + BigInt(params.maxWidthMs);
  const checkpointEvery = BigInt(params.checkpointEveryMs);
  if (elapsed > 4n * (period > checkpointEvery ? period : checkpointEvery)) {
    return initialFeed(datum, sample, range);
  }
  const cumulative = datum.cumulative + datum.price * elapsed;
  const [ , target ] = [datum.price, datum.pendingPrice, sample.price].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const clampElapsed = version === "native" || elapsed < period ? elapsed : period;
  const delta = BigInt(params.maxMoveBpsPerMin) * datum.price * clampElapsed / 600_000_000n;
  const upper = datum.price + delta;
  const lower = datum.price > delta ? datum.price - delta : 1n;
  const warmup = BigInt(Math.max(2, params.warmup));
  const warming = version === "native" && datum.observations < warmup;
  const price = warming ? target : target < lower ? lower : target > upper ? upper : target;
  const observations = datum.observations < 36n ? datum.observations + 1n : 36n;
  const point = { time, cumulative };
  let checkpoints: Checkpoint[];
  if (version === "native" && observations < warmup) checkpoints = [];
  else if (version === "native" && (warming || datum.checkpoints.length === 0)) checkpoints = [point];
  else checkpoints = time - datum.checkpoints[0].time >= checkpointEvery ? [point, ...datum.checkpoints] : datum.checkpoints;
  return {
    ...datum, price, lastObservationMs: time, lastObservationUpperMs: BigInt(range.until),
    observations,
    cumulative, pendingPrice: sample.price, depth: sample.depth,
    checkpoints: checkpoints.slice(0, params.maxCheckpoints),
  };
}

export function readNativePrice(
  datum: FeedDatum, config: MarketConfig, lower: bigint, upper = lower,
): NativePriceReading | null {
  if (![config.windowMs, config.maxStalenessMs, config.warmup].every((v) => Number.isSafeInteger(v) && v > 0) ||
      config.warmup > 36 || upper < lower || datum.price <= 0n || datum.depth <= 0n) return null;
  const elapsed = lower - datum.lastObservationMs;
  if (elapsed < 0n || upper - datum.lastObservationMs > BigInt(config.maxStalenessMs) ||
    datum.observations < BigInt(config.warmup)) return null;
  const window = BigInt(config.windowMs);
  const point = datum.checkpoints.find(({ time }) => lower - time >= window);
  if (!point) return null;
  const age = lower - point.time;
  if (age <= 0n || age > 2n * window) return null;
  const twap = (datum.cumulative + datum.price * elapsed - point.cumulative) / age;
  if (twap <= 0n) return null;
  return {
    twap, confirmed: datum.price, depth: datum.depth, asOfMs: datum.lastObservationMs,
    confirmations: datum.observations, effectiveWindowMs: age, base: datum.base, quote: datum.quote,
  };
}

export function readTwap(datum: FeedDatum, config: MarketConfig, lower: bigint, upper = lower): bigint | null {
  return readNativePrice(datum, config, lower, upper)?.twap ?? null;
}

function feedScript(config: FeedConfig, networkId: number, version: FeedVersion) {
  const settings = settingsRefFor(config.settings, networkId);
  if (config.aggregation !== undefined) {
    if (version !== "native") throw new Error("Composite pricing requires a native feed.");
    return scriptFromBlueprint("composite.mint", [settings.policyId, settings.tokenName, rulesData(rulesFor(config))]);
  }
  const name = version === "legacy" ? "feed" : version;
  return scriptFromBlueprint(`${name}.mint`, [settings.policyId, settings.tokenName, poolSourceData(config.source)]);
}

function feedContract(config: FeedConfig, networkId: number, version: FeedVersion) {
  const script = feedScript(config, networkId, version);
  const policyId = resolveScriptHash(script.code, script.version);
  return { script, policyId, address: serializeAddressObj(scriptAddress(policyId), networkId) };
}

export function nativeFeedIdentity(deployment: NativeFeedDeployment, networkId: number) {
  const { policyId, address } = feedContract(deployment, networkId, "native");
  return { policyId, address, feedName: deployment.feedName };
}

function selectedNetwork(network: MarketInput["network"]): string {
  return typeof network === "string" ? network : network.name;
}

async function referencePayer(builder: TxBuilder, wallet: TxWallet) {
  const snapshot = await builder.readPayer(wallet);
  if (!deserializeAddress(snapshot.changeAddress).pubKeyHash) throw new Error("The keeper needs a payment key address.");
  return {
    ...snapshot,
    signTx: wallet.signTx?.bind(wallet),
    signTxWitnesses: "signTxWitnesses" in wallet ? wallet.signTxWitnesses?.bind(wallet) : undefined,
  };
}

export async function buildFeedReference(
  input: MarketInput, deployment: NativeFeedDeployment,
): Promise<{ built: BuiltTx; reference: UTxO["input"] }> {
  if (!input.wallet) throw new Error("Connect a funded keeper wallet to publish a reference script.");
  if (deployment.feedVersion !== "native" || deployment.network !== selectedNetwork(input.network)) {
    throw new Error("A reference script requires a native feed on its recorded network.");
  }
  const builder = new TxBuilder(input);
  const script = feedScript(deployment, networkConfig(input.network).networkId, "native");
  const payer = await referencePayer(builder, input.wallet);
  const built = await builder.build(output({
    label: "reference", address: payer.changeAddress, value: {}, scriptRef: script,
  }), { payer, canSelect: (candidate) => !candidate.script });
  const { txHash, outputIndex } = outputOf(built, "reference");
  return { built, reference: { txHash, outputIndex } };
}

export async function registerFeed(
  input: MarketInput, config: FeedConfig & { tracked?: boolean; feedVersion?: "native"; registrationSeed?: PoolRef },
): Promise<{ built: BuiltTx; feedName: string; registrationSeed: PoolRef }> {
  const { network, provider, wallet } = input;
  if (!wallet) throw new Error("Connect a funded wallet to register the feed.");
  const builder = new TxBuilder(input);
  const networkId = networkConfig(network).networkId;
  const settings = settingsRefFor(config.settings, networkId);
  if (config.tracked && config.feedVersion) throw new Error("Select a native or tracked pool feed.");
  const version = config.tracked ? "tracked" : config.feedVersion ?? "legacy";
  const script = feedScript(config, networkId, version);
  const [state, payer] = await Promise.all([
    readSettings(provider, settings), builder.readPayer(wallet),
  ]);
  const chosen = config.registrationSeed;
  const seed = payer.utxos.find(({ txHash, outputIndex, script }) =>
    (version !== "native" || !script) && (!chosen || (txHash === chosen.txHash && outputIndex === chosen.outputIndex)));
  if (!seed) throw new Error(chosen ? "The recorded feed registration seed is spent or unavailable." :
    "The wallet has no seed UTxO for this feed.");
  const range = await validityAtTip(input, state.params.maxWidthMs);
  const members = config.aggregation ? await readPools(provider, rulesFor(config), range.from) : undefined;
  const pools = members?.map(s => s.utxo) ?? [await readPool(provider, config.poolAddress, config.source)];
  const sample = members ? { price: 0n, depth: 0n } : poolSample(pools[0], config.source);
  assertObservationAllowed(state.params, members ? undefined : sample);
  const seedData = mConStr0([seed.txHash, seed.outputIndex]);
  const feedName = core.blake2b.hash(core.HexBlob(serializeData(seedData, "Mesh")), 28);
  const feedPolicy = resolveScriptHash(script.code, script.version);
  const initial = initialFeed(config.source, sample, range);
  const assets: Record<string, bigint> = { [feedName]: 1n };
  if (members) assets[feedName + "01"] = 1n;
  const built = await builder.build([
    spend.pubKey({ utxo: seed }), referenceInput({ utxo: state.utxo }), ...pools.map(utxo => referenceInput({ utxo })), validity(range),
    mint.plutus({ script, assets,
      redeemer: { data: tx => members
        ? mConStr0([seedData, pools.map(p => tx.referenceInput(p)), tx.output("feed"), tx.output("activity")])
        : mConStr0([seedData, tx.referenceInput(pools[0]), tx.output("feed")]) } }),
    output({ label: "feed", address: builder.scriptAddress(script), value: { lovelace: 15_000_000n, [feedPolicy + feedName]: 1n },
      datum: { type: "inline", data: config.tracked ? trackedData(initial, pools[0].input, 0n) : feedData(initial) } }),
    ...(members ? [output({ label: "activity", address: builder.scriptAddress(script),
      value: { lovelace: 5_000_000n, [feedPolicy + feedName + "01"]: 1n },
      datum: { type: "inline", data: activityData(members.map(m => m.snapshot), state.params.minDepth) } })] : []),
  ], { payer: wallet, canSelect: (candidate) => version !== "native" || !candidate.script });
  return { built, feedName, registrationSeed: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
}

export async function registerNativeFeed(
  input: MarketInput, config: NativeFeedConfig, seed?: PoolRef,
): Promise<{ built: BuiltTx; deployment: NativeFeedDeployment }> {
  const feedVersion = "native";
  const { built, feedName, registrationSeed } = await registerFeed(input, { ...config, feedVersion, registrationSeed: seed });
  return { built, deployment: { ...config, feedVersion, feedName, registrationSeed, network: selectedNetwork(input.network) } };
}

function assertObservationAllowed(params: DweltParams, sample?: Sample): void {
  if (params.paused) throw new Error("Dwelt observations are paused in Settings.");
  if (sample && sample.depth < BigInt(params.minDepth)) throw new Error("The source pool's quote reserve is below Settings' minimum depth.");
}

export class DweltOracle {
  readonly address: string;
  readonly policyId: string;
  readonly settings;
  private readonly builder: TxBuilder;
  private readonly script;
  private readonly unit: string;
  private readonly version: FeedVersion;

  constructor(private readonly input: MarketInput & { deployment: PoolMarketDeployment }) {
    const { deployment } = input;
    if ((deployment.network && deployment.network !== selectedNetwork(input.network)) ||
        (deployment.feedVersion === "native" && (!deployment.network || deployment.usd))) {
      throw new Error("The native feed deployment must use its recorded network and pool pricing.");
    }
    this.version = deployment.usd ? "tracked" : deployment.feedVersion ?? "legacy";
    const networkId = networkConfig(input.network).networkId;
    this.builder = new TxBuilder(input);
    const contract = feedContract(deployment, networkId, this.version);
    this.script = contract.script;
    this.policyId = contract.policyId;
    this.address = contract.address;
    this.settings = settingsRefFor(input.deployment.settings, networkId);
    this.unit = this.policyId + input.deployment.feedName;
  }

  async findCurrent(): Promise<PoolFeedState | undefined> {
    const { aggregation } = this.input.deployment;
    const outputs = await this.input.provider.fetchAddressUTxOs(this.address, aggregation ? undefined : this.unit);
    if (!outputs.some(u => hasAsset(u, this.unit))) return undefined;
    const candidates = outputs.filter((candidate) => candidate.output.address === this.address && !!candidate.output.plutusData &&
      candidate.output.amount.length === 2 && lovelace(candidate) > 0n && hasAsset(candidate, this.unit) &&
      (this.version !== "native" || !candidate.output.scriptRef));
    if (candidates.length !== 1) throw new Error("Expected one authenticated Dwelt feed NFT on this network.");
    const [utxo] = candidates;
    const data = utxo.output.plutusData!;
    const state = this.version === "tracked" ? decodeTrackedFeed(data) : { datum: decodeFeed(data) };
    const { source } = this.input.deployment;
    if (!sameAsset(state.datum.base, source.base) || !sameAsset(state.datum.quote, source.quote)) {
      throw new Error("The Dwelt feed's pair differs from its configured pool.");
    }
    const activity = aggregation && readActivity(outputs, utxo, this.unit, 1 + aggregation.additional.length, state.datum.lastObservationMs);
    return { utxo, ...state, activity };
  }

  async current(): Promise<PoolFeedState> {
    const state = await this.findCurrent();
    if (!state) throw new Error("The configured Dwelt feed NFT is missing from this network.");
    return state;
  }

  async read(options: { windowMs?: number; includePoolSpot?: boolean } = {}): Promise<PoolPriceReading> {
    const { provider, deployment } = this.input;
    const windowMs = options.windowMs ?? deployment.windowMs;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error("The price window must be a positive whole number of milliseconds.");
    const [{ utxo, datum, poolRef, changedAfter, activity }, settings, now, pool, fx] = await Promise.all([
      this.current(), readSettings(provider, this.settings), chainTime(provider),
      deployment.aggregation || options.includePoolSpot === false ? undefined
        : readPool(provider, deployment.poolAddress, deployment.source).catch(() => undefined),
      deployment.usd ? readFxOracle(provider, deployment.usd.fx).catch(() => undefined) : undefined,
    ]);
    const time = BigInt(now);
    const { price, depth, lastObservationMs, observations, checkpoints } = datum;
    const history = readNativePrice(datum, { ...deployment, windowMs }, time);
    const twap = history?.twap ?? null;
    const sourceStale = changedAfter !== undefined && changedAfter > 0n &&
      time - changedAfter > BigInt(deployment.maxStalenessMs);
    const sourceWarming = changedAfter === 0n;
    let status: PoolPriceReading["status"] = "live";
    if (settings.params.paused) status = "paused";
    else if (sourceStale || time - lastObservationMs > BigInt(deployment.maxStalenessMs)) status = "stale";
    else if (deployment.aggregation && depth === 0n) status = "suspended";
    else if (depth < BigInt(settings.params.minDepth)) status = "thin";
    else if (sourceWarming || twap === null) status = "warming";
    let sources: SourceReading[] | undefined;
    if (deployment.aggregation) {
      const rules = rulesFor(deployment);
      if (!activity) throw new Error("Missing Dwelt activity.");
      const result = consensus(rules, activity.states, activity.minDepth,
        { from: Number(lastObservationMs), until: Number(datum.lastObservationUpperMs) });
      if ((result.quote?.price ?? 0n) !== datum.pendingPrice || (result.quote?.depth ?? 0n) !== depth) {
        throw new Error("Pool activity does not match the confirmed feed output.");
      }
      sources = result.sources;
    }
    const spot = pool ? poolSample(pool, deployment.source).price : null;
    const marketTwap = sourceStale || sourceWarming ? null : twap;
    return { status, price, twap, depth, sources, asOfMs: time, lastObservationMs,
      minDepth: activity?.minDepth ?? settings.params.minDepth,
      lastObservationUpperMs: datum.lastObservationUpperMs, feedOutRef: outRef(utxo), changedAfter,
      poolOutRef: poolRef ? `${poolRef.txHash}#${poolRef.outputIndex}` : undefined,
      nextObservationMs: datum.lastObservationUpperMs + BigInt(settings.params.minGapMs), observations, checkpoints, spot,
      latestPoolOutRef: pool ? outRef(pool) : undefined,
      windowMs: history?.effectiveWindowMs ?? BigInt(windowMs), effectiveWindowMs: history?.effectiveWindowMs ?? null,
      pendingPrice: datum.pendingPrice, nativeReading: status === "live" && this.version !== "tracked" ? history ?? undefined : undefined,
      costToMove: deployment.aggregation ? undefined : { fivePercent: costToMove(depth, 500), tenPercent: costToMove(depth, 1_000) },
      usd: deployment.usd ? readUsdPrice(fx, deployment.usd.fx.maxAgeMs, time, price, marketTwap, spot) : undefined,
    };
  }

  async anchor(reported: bigint, maxDeviationBps: number, options: { windowMs?: number } = {}): Promise<boolean> {
    const { nativeReading } = await this.read(options);
    return nativeReading !== undefined && anchorOk(reported, nativeReading, maxDeviationBps);
  }

  private async resolveTradePrice(maxUntilMs?: bigint) {
    const { deployment, provider } = this.input;
    const [feed, fx] = await Promise.all([
      this.current(), deployment.usd ? readFxOracle(provider, deployment.usd.fx) : undefined,
    ]);
    const { datum, changedAfter } = feed;
    const maxAge = BigInt(deployment.maxStalenessMs);
    let feedExpiresAt = datum.lastObservationMs + maxAge;
    let fxExpiresAt: bigint | undefined;
    if (deployment.usd) {
      if (changedAfter === undefined || changedAfter <= 0n) {
        throw new Error("The tracked Dwelt feed has yet to observe a qualifying pool change.");
      }
      const report = fx!.report;
      const sourceExpiresAt = changedAfter + maxAge;
      if (sourceExpiresAt < feedExpiresAt) feedExpiresAt = sourceExpiresAt;
      const observedExpiry = report.observedAtMs + BigInt(deployment.usd.fx.maxAgeMs);
      fxExpiresAt = observedExpiry < report.expiresAtMs ? observedExpiry : report.expiresAtMs;
    }
    const feedExpiry = fxExpiresAt !== undefined && fxExpiresAt < feedExpiresAt ? fxExpiresAt : feedExpiresAt;
    const expiresAt = maxUntilMs !== undefined && maxUntilMs < feedExpiry ? maxUntilMs : feedExpiry;
    const range = await lendingValidity(this.input, Number(expiresAt));
    const lower = BigInt(range.from);
    const upper = BigInt(range.until);
    const twap = readTwap(datum, deployment, lower, upper);
    if (deployment.usd && fx && fxReportStatus(fx.report, deployment.usd.fx.maxAgeMs, lower, upper) !== "live") {
      throw new Error("The stable/USD FX report is stale, expired, or newer than this transaction's start time.");
    }
    const price = twap !== null && fx ? stablePriceToUsd(twap, fx.report.stableUsdMicros) : twap;
    if (twap === null || price === null || price <= 0n) throw new Error("The Dwelt feed lacks a fresh trading price and enough history.");
    return { feed, fx, twap, price, range, feedExpiresAt, fxExpiresAt };
  }

  async tradingPrice(options: { maxUntilMs?: bigint } = {}): Promise<MarketPricing & { range: Validity }> {
    const { feed, fx, price, range } = await this.resolveTradePrice(options.maxUntilMs);
    return { utxo: feed.utxo, price, range, fxUtxo: fx?.utxo };
  }

  async priceProof(): Promise<PriceProof> {
    const { deployment, provider, network } = this.input;
    if (!deployment.usd) throw new Error("A composition proof requires a USD market.");
    const { feed, fx, twap, price, range, feedExpiresAt, fxExpiresAt } = await this.resolveTradePrice();
    const { datum, poolRef, changedAfter } = feed;
    if (!poolRef || changedAfter === undefined || !fx || fxExpiresAt === undefined) {
      throw new Error("The tracked USD sources are missing from the pricing snapshot.");
    }
    const reference = `${poolRef.txHash}#${poolRef.outputIndex}`;
    const output = (await provider.fetchUTxOs(poolRef.txHash, poolRef.outputIndex).catch(() => []))
      .filter((utxo) => outRef(utxo) === reference && utxo.output.address === deployment.poolAddress);
    if (output.length !== 1) throw new Error(`The indexer did not return the exact sampled pool output ${reference}.`);
    const { price: spot, baseReserve, quoteReserve } = samplePoolReserves(output[0], deployment.source);
    if (spot !== datum.pendingPrice || quoteReserve !== datum.depth) {
      throw new Error(`The archived reserves at ${reference} do not match the tracked observation.`);
    }
    const origin = await provider.get(`txs/${poolRef.txHash}`).catch(() => undefined);
    const seconds = Number(origin?.block_time ?? Number.NaN);
    const slot = Number(origin?.slot ?? Number.NaN);
    const timestamp = Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1_000
      : Number.isSafeInteger(slot) && slot >= 0 ? slotToBeginUnixTime(slot, networkConfig(network).slotConfig) : Number.NaN;
    if (origin?.hash !== poolRef.txHash || origin.valid_contract === false || !Number.isSafeInteger(timestamp) ||
      timestamp <= 0 || BigInt(timestamp) > datum.lastObservationUpperMs) {
      throw new Error(`The indexer did not confirm an archival block time for sampled pool output ${reference}.`);
    }
    return {
      price, scale: PRICE_SCALE, range,
      pool: { outRef: reference, address: deployment.poolAddress, confirmedAtMs: BigInt(timestamp),
        base: deployment.source.base, quote: deployment.source.quote, baseReserve, quoteReserve, spot },
      feed: { outRef: outRef(feed.utxo), observedAtMs: datum.lastObservationMs,
        observationUpperMs: datum.lastObservationUpperMs, changedAfterMs: changedAfter, expiresAtMs: feedExpiresAt, twap },
      fx: { outRef: outRef(fx.utxo), stableUsdMicros: fx.report.stableUsdMicros, observedAtMs: fx.report.observedAtMs,
        reportedExpiresAtMs: fx.report.expiresAtMs, expiresAtMs: fxExpiresAt },
    };
  }

  async referenceWitness(reference: UTxO["input"]) {
    const { wallet } = this.input;
    if (!wallet) throw new Error("Connect the keeper wallet to verify its reference script.");
    if (this.version !== "native") throw new Error("A keeper reference script requires a native feed.");
    const payer = await referencePayer(this.builder, wallet);
    const held = payer.utxos.find(({ txHash, outputIndex }) =>
      txHash === reference.txHash && outputIndex === reference.outputIndex);
    if (!held || held.address !== payer.changeAddress) {
      throw new Error("The configured reference script is missing from the keeper address.");
    }
    if (held.script?.type !== "plutus" || held.script.version !== this.script.version || held.script.hash !== this.policyId) {
      throw new Error("The configured reference script does not match the native feed validator.");
    }
    return { payer, script: { reference: held } };
  }

  async observe(maxValidityMs?: number, state?: PoolFeedState, reference?: UTxO["input"],
    start: "tip" | "eligible" = "tip"): Promise<BuiltTx> {
    const { provider, deployment, wallet } = this.input;
    if (!wallet) throw new Error("Connect a funded wallet to publish an observation.");
    const [{ utxo, datum, poolRef, changedAfter, activity: previous }, settings, witness, single] = await Promise.all([
      state ?? this.current(), readSettings(provider, this.settings),
      reference === undefined ? { payer: wallet, script: this.script } : this.referenceWitness(reference),
      deployment.aggregation ? undefined : readPool(provider, deployment.poolAddress, deployment.source),
    ]);
    const sample = single && poolSample(single, deployment.source);
    assertObservationAllowed(settings.params, sample);
    const maxWidth = Math.min(maxValidityMs ?? settings.params.maxWidthMs, settings.params.maxWidthMs);
    const nextAt = datum.lastObservationUpperMs + BigInt(settings.params.minGapMs);
    const earliest = start === "eligible" && this.version === "native" && this.input.network === "preprod" ? Number(nextAt) : 0;
    const range = await validityAtTip(this.input, maxWidth, undefined, earliest);
    if (BigInt(range.from) < nextAt) throw new Error(`The next observation is eligible at ${new Date(Number(nextAt)).toISOString()}.`);
    if (!single || !sample) {
      const rules = rulesFor(deployment);
      if (!previous) throw new Error("Missing Dwelt activity.");
      const members = await readPools(provider, rules, range.from);
      const states = track(rules, previous.states, members.map(m => m.snapshot), datum.lastObservationMs, settings.params.minDepth);
      const { quote } = consensus(rules, states, settings.params.minDepth, range);
      const next = !quote || !datum.depth || BigInt(range.from) - datum.lastObservationMs > BigInt(rules.maxAge)
        ? initialFeed(deployment.source, quote ?? { price: 0n, depth: 0n }, range)
        : applySample(datum, quote, range, settings.params, "native");
      return this.builder.build([
        referenceInput({ utxo: settings.utxo }), ...members.map(m => referenceInput({ utxo: m.utxo })), validity(range),
        ...[utxo, previous.utxo].map(input => spend.plutus({ utxo: input, script: witness.script,
          redeemer: { data: tx => mConStr0([members.map(m => tx.referenceInput(m.utxo)), tx.output("feed"), tx.output("activity")]) } })),
        output({ label: "feed", address: this.address, value: { lovelace: lovelace(utxo), [this.unit]: 1n },
          datum: { type: "inline", data: feedData(next) } }),
        output({ label: "activity", address: this.address, value: { lovelace: lovelace(previous.utxo), [this.unit + "01"]: 1n },
          datum: { type: "inline", data: activityData(states, settings.params.minDepth) } }),
      ], { payer: witness.payer, canSelect: candidate => !candidate.script });
    }
    const pool = single;
    const next = applySample(datum, sample, range, settings.params, this.version === "native" ? "native" : "legacy");
    const tracked = poolRef !== undefined && changedAfter !== undefined ? { poolRef, changedAfter } : undefined;
    const nextDatum = tracked ? trackedData(next, pool.input,
      trackedSourceChanged(tracked, pool.input, datum, sample) ? datum.lastObservationMs : tracked.changedAfter,
    ) : feedData(next);
    return this.builder.build([
      referenceInput({ utxo: settings.utxo }), referenceInput({ utxo: pool }), validity(range),
      spend.plutus({ utxo, script: witness.script,
        redeemer: { data: (tx) => mConStr0([tx.referenceInput(pool), tx.output("feed")]) } }),
      output({ label: "feed", address: this.address, value: { lovelace: lovelace(utxo), [this.unit]: 1n },
        datum: { type: "inline", data: nextDatum } }),
    ], { payer: witness.payer, canSelect: (candidate) => this.version !== "native" || !candidate.script });
  }
}

export function fixtureMarketConfig(): MarketConfig {
  return { windowMs: 16_000, maxStalenessMs: 120_000, warmup: 2 };
}
