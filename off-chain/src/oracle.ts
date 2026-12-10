import {
  type BuiltTx,
  core,
  type Data,
  type IFetcher,
  mConStr0,
  mint,
  networkConfig,
  output,
  referenceInput,
  resolveScriptHash,
  serializeData,
  spend,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asInt, decodeData, fieldsOf } from "./data.js";
import { chainTime, hasAsset, lovelace, type MarketInput, type Validity, validityAtTip } from "./ledger.js";
import { type AssetId, assetData, decodeAsset, type FixtureDeployment, poolSample, type PoolSource, poolSourceData, readPool } from "./pool.js";
import { type DweltParams, readSettings, settingsRefFor, type SettingsDeployment } from "./settings.js";

export type MarketConfig = { windowMs: number; maxStalenessMs: number; warmup: number };
export type FeedConfig = {
  settings: SettingsDeployment;
  source: PoolSource;
  poolAddress: string;
};
export type MarketDeployment = FeedConfig & MarketConfig & {
  feedName: string;
  baseSymbol: string;
  baseDecimals: number;
  fixture?: FixtureDeployment;
};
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
export type PriceReading = {
  status: "live" | "paused" | "warming" | "stale" | "thin";
  price: bigint;
  twap: bigint | null;
  depth: bigint;
  asOfMs: bigint;
  lastObservationMs: bigint;
  nextObservationMs: bigint;
  observations: bigint;
  checkpoints: Checkpoint[];
  windowMs: bigint;
  spot: bigint | null;
};

type Sample = { price: bigint; depth: bigint };

function feedData(datum: FeedDatum): Data {
  return mConStr0([
    assetData(datum.base), assetData(datum.quote), datum.price, datum.lastObservationMs,
    datum.lastObservationUpperMs, datum.observations, datum.cumulative, datum.pendingPrice,
    datum.depth, datum.checkpoints.map((point) => mConStr0([point.time, point.cumulative])),
  ]);
}

export function decodeFeed(cbor: string): FeedDatum {
  const [base, quote, price, lower, upper, confirmations, cumulative, pending, depth, checkpoints] =
    fieldsOf(decodeData(cbor), 0, 10);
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

export function initialFeed(source: Pick<PoolSource, "base" | "quote">, sample: Sample, range: Validity): FeedDatum {
  const time = BigInt(range.from);
  return {
    base: source.base, quote: source.quote, price: sample.price, lastObservationMs: time,
    lastObservationUpperMs: BigInt(range.until), observations: 0n, cumulative: 0n,
    pendingPrice: sample.price, depth: sample.depth, checkpoints: [{ time, cumulative: 0n }],
  };
}

export function applySample(datum: FeedDatum, sample: Sample, range: Validity, params: DweltParams): FeedDatum {
  const time = BigInt(range.from);
  const elapsed = time - datum.lastObservationMs;
  const period = BigInt(params.minGapMs) + BigInt(params.maxWidthMs);
  const checkpointEvery = BigInt(params.checkpointEveryMs);
  if (elapsed > 4n * (period > checkpointEvery ? period : checkpointEvery)) {
    return initialFeed(datum, sample, range);
  }
  const cumulative = datum.cumulative + datum.price * elapsed;
  const [ , target ] = [datum.price, datum.pendingPrice, sample.price].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const delta = BigInt(params.maxMoveBpsPerMin) * datum.price * (elapsed < period ? elapsed : period) / 600_000_000n;
  const upper = datum.price + delta;
  const lower = datum.price > delta ? datum.price - delta : 1n;
  const price = target < lower ? lower : target > upper ? upper : target;
  const shouldCheckpoint = time - datum.checkpoints[0].time >= checkpointEvery;
  const checkpoints = shouldCheckpoint ? [{ time, cumulative }, ...datum.checkpoints] : datum.checkpoints;
  return {
    ...datum, price, lastObservationMs: time, lastObservationUpperMs: BigInt(range.until),
    observations: datum.observations < 36n ? datum.observations + 1n : 36n,
    cumulative, pendingPrice: sample.price, depth: sample.depth,
    checkpoints: checkpoints.slice(0, params.maxCheckpoints),
  };
}

export function readTwap(datum: FeedDatum, config: MarketConfig, lower: bigint, upper = lower): bigint | null {
  const elapsed = lower - datum.lastObservationMs;
  if (elapsed < 0n || upper - datum.lastObservationMs > BigInt(config.maxStalenessMs) ||
    datum.observations < BigInt(config.warmup)) return null;
  const window = BigInt(config.windowMs);
  const point = datum.checkpoints.find(({ time }) => lower - time >= window);
  if (!point) return null;
  const age = lower - point.time;
  if (age <= 0n || age > 2n * window) return null;
  return (datum.cumulative + datum.price * elapsed - point.cumulative) / age;
}

function feedScript(config: FeedConfig, networkId: number) {
  const settings = settingsRefFor(config.settings, networkId);
  return scriptFromBlueprint("feed.mint", [settings.policyId, settings.tokenName, poolSourceData(config.source)]);
}

export async function registerFeed(
  input: MarketInput, config: FeedConfig,
): Promise<{ built: BuiltTx; feedName: string }> {
  const { network, provider, wallet } = input;
  if (!wallet) throw new Error("Connect a funded wallet to register the feed.");
  const builder = new TxBuilder(input);
  const networkId = networkConfig(network).networkId;
  const settings = settingsRefFor(config.settings, networkId);
  const script = feedScript(config, networkId);
  const [state, pool, payer] = await Promise.all([
    readSettings(provider, settings), readPool(provider, config.poolAddress, config.source), builder.readPayer(wallet),
  ]);
  const seed = payer.utxos[0];
  if (!seed) throw new Error("The wallet has no seed UTxO for this feed.");
  const sample = poolSample(pool, config.source);
  assertObservationAllowed(state.params, sample);
  const range = await validityAtTip(input, state.params.maxWidthMs);
  const seedData = mConStr0([seed.txHash, seed.outputIndex]);
  const feedName = core.blake2b.hash(core.HexBlob(serializeData(seedData, "Mesh")), 28);
  const feedPolicy = resolveScriptHash(script.code, script.version);
  const built = await builder.build([
    spend.pubKey({ utxo: seed }), referenceInput({ utxo: state.utxo }), referenceInput({ utxo: pool }), validity(range),
    mint.plutus({ script, assets: { [feedName]: 1n },
      redeemer: { data: (tx) => mConStr0([seedData, tx.referenceInput(pool), tx.output("feed")]) } }),
    output({ label: "feed", address: builder.scriptAddress(script), value: { lovelace: 15_000_000n, [feedPolicy + feedName]: 1n },
      datum: { type: "inline", data: feedData(initialFeed(config.source, sample, range)) } }),
  ], { payer: wallet });
  return { built, feedName };
}

function assertObservationAllowed(params: DweltParams, sample: Sample): void {
  if (params.paused) throw new Error("Dwelt observations are paused in Settings.");
  if (sample.depth < BigInt(params.minDepth)) throw new Error("The source pool's quote reserve is below Settings' minimum depth.");
}

export class DweltOracle {
  readonly address: string;
  readonly policyId: string;
  readonly settings;
  private readonly builder: TxBuilder;
  private readonly script;
  private readonly unit: string;

  constructor(private readonly input: MarketInput & { deployment: MarketDeployment }) {
    const networkId = networkConfig(input.network).networkId;
    this.builder = new TxBuilder(input);
    this.script = feedScript(input.deployment, networkId);
    this.policyId = resolveScriptHash(this.script.code, this.script.version);
    this.address = this.builder.scriptAddress(this.script);
    this.settings = settingsRefFor(input.deployment.settings, networkId);
    this.unit = this.policyId + input.deployment.feedName;
  }

  async current(): Promise<{ utxo: UTxO; datum: FeedDatum }> {
    const utxo = (await this.input.provider.fetchAddressUTxOs(this.address, this.unit))
      .find((candidate) => candidate.output.address === this.address && !!candidate.output.plutusData &&
        candidate.output.amount.length === 2 && hasAsset(candidate, this.unit));
    if (!utxo) throw new Error("The configured Dwelt feed NFT is missing from this network.");
    return { utxo, datum: decodeFeed(utxo.output.plutusData!) };
  }

  async read(): Promise<PriceReading> {
    const { provider, deployment } = this.input;
    const [{ datum }, settings, now, pool] = await Promise.all([
      this.current(), readSettings(provider, this.settings), chainTime(provider),
      readPool(provider, deployment.poolAddress, deployment.source).catch(() => undefined),
    ]);
    const time = BigInt(now);
    const { price, depth, lastObservationMs, observations, checkpoints } = datum;
    const twap = readTwap(datum, deployment, time);
    let status: PriceReading["status"] = "live";
    if (settings.params.paused) status = "paused";
    else if (time - lastObservationMs > BigInt(deployment.maxStalenessMs)) status = "stale";
    else if (depth < BigInt(settings.params.minDepth)) status = "thin";
    else if (twap === null) status = "warming";
    const spot = pool ? poolSample(pool, deployment.source).price : null;
    const point = checkpoints.find(({ time: at }) => time - at >= BigInt(deployment.windowMs));
    return { status, price, twap, depth, asOfMs: time, lastObservationMs,
      nextObservationMs: datum.lastObservationUpperMs + BigInt(settings.params.minGapMs), observations, checkpoints, spot,
      windowMs: point ? time - point.time : BigInt(deployment.windowMs) };
  }

  async tradingPrice(): Promise<{ utxo: UTxO; price: bigint; range: Validity }> {
    const { deployment } = this.input;
    const { utxo, datum } = await this.current();
    const range = await validityAtTip(this.input, 90_000, Number(datum.lastObservationMs) + deployment.maxStalenessMs);
    const price = readTwap(datum, deployment, BigInt(range.from), BigInt(range.until));
    if (price === null || price <= 0n) throw new Error("The Dwelt feed lacks a fresh trading price and enough history.");
    return { utxo, price, range };
  }

  async observe(): Promise<BuiltTx> {
    const { provider, deployment, wallet } = this.input;
    if (!wallet) throw new Error("Connect a funded wallet to publish an observation.");
    const [{ utxo, datum }, settings, pool] = await Promise.all([
      this.current(), readSettings(provider, this.settings), readPool(provider, deployment.poolAddress, deployment.source),
    ]);
    const sample = poolSample(pool, deployment.source);
    assertObservationAllowed(settings.params, sample);
    const range = await validityAtTip(this.input, settings.params.maxWidthMs);
    const nextAt = datum.lastObservationUpperMs + BigInt(settings.params.minGapMs);
    if (BigInt(range.from) < nextAt) throw new Error(`The next observation is eligible at ${new Date(Number(nextAt)).toISOString()}.`);
    const next = applySample(datum, sample, range, settings.params);
    return this.builder.build([
      referenceInput({ utxo: settings.utxo }), referenceInput({ utxo: pool }), validity(range),
      spend.plutus({ utxo, script: this.script,
        redeemer: { data: (tx) => mConStr0([tx.referenceInput(pool), tx.output("feed")]) } }),
      output({ label: "feed", address: this.address, value: { lovelace: lovelace(utxo), [this.unit]: 1n },
        datum: { type: "inline", data: feedData(next) } }),
    ], { payer: wallet });
  }
}

export function fixtureMarketConfig(): MarketConfig {
  return { windowMs: 16_000, maxStalenessMs: 120_000, warmup: 2 };
}
