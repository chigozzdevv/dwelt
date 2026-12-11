import { networkConfig, slotToBeginUnixTime, type UTxO } from "@meshsdk/core";

import { asInt, decodeData, fieldsOf } from "./data.js";
import { decodeFxReport, findFxOracle, fxReportStatus, fxScriptHash, type FxReading, type FxStatus } from "./fx.js";
import { chainTime, hasAsset, lovelace, outRef, validityAtTip, type MarketInput, type Validity } from "./ledger.js";
import type { DirectMarketDeployment, PoolComparison } from "./oracle.js";
import { ADA, PRICE_SCALE, readPool, sameAsset, samplePoolReserves } from "./pool.js";
import { USD_MICROS, validateUsdRisk } from "./pricing.js";
import { readAdaPublisherEvidence } from "./usd-publisher.js";

export type DirectReport = {
  outRef: string;
  address: string;
  policyId: string;
  tokenName: string;
  usdMicros: bigint;
  observedAtMs: bigint;
  reportedExpiresAtMs: bigint;
  expiresAtMs: bigint;
  evidenceStatus: "verified" | "absent" | "invalid";
  observations: ReturnType<typeof readAdaPublisherEvidence>;
};
export type PoolComparisonReading = {
  outRef: string;
  address: string;
  spot: bigint;
  baseReserve: bigint;
  quoteReserve: bigint;
  confirmedAtMs: bigint;
  quoteSymbol: string;
  quoteDecimals: number;
};
export type DirectPriceReading = {
  kind: "direct";
  status: FxStatus;
  asOfMs: bigint;
  mark: bigint | null;
  feed: DirectReport | null;
  comparison: PoolComparisonReading | null;
};
type DirectSource = FxReading & { evidenceCount: number };
export type ReportPoint = { at: bigint; value: bigint };

function validateDirectReport(current: FxReading): DirectSource {
  const { output } = current.utxo;
  const [generic] = fieldsOf(decodeData(output.plutusData!), 0, 1);
  const [fields] = fieldsOf(generic, 2, 1);
  const precision = fields.map?.find(({ k }) => k.int !== undefined && asInt(k) === 3n);
  if (output.scriptRef || output.scriptHash || current.report.observedAtMs <= 0n || !precision || asInt(precision.v) !== 6n) {
    throw new Error("Invalid ADA/USD report precision, observation timestamp, or reference script.");
  }
  return { ...current, evidenceCount: fields.map!.filter(({ k }) => k.int !== undefined && asInt(k) === 4n).length };
}

export class DirectOracle {
  readonly policyId: string;
  readonly address: string;
  private comparison: PoolComparisonReading | null = null;
  private pollingComparison = false;

  constructor(private readonly input: MarketInput & { deployment: DirectMarketDeployment }) {
    const { deployment, network } = input;
    const { feed } = deployment;
    const name = typeof network === "string" ? network : network.name;
    if (!feed || deployment.baseSymbol !== "ADA" || deployment.baseDecimals !== 6 ||
      (deployment.network !== undefined && deployment.network !== name) ||
      !feed.stableAsset || !sameAsset(feed.stableAsset, ADA) || feed.tokenName !== "4144" ||
      fxScriptHash(feed, network) !== feed.policyId) {
      throw new Error("The direct ADA/USD market requires its AD singleton at the publisher's script address on this network.");
    }
    validateUsdRisk(deployment.usd, feed.maxAgeMs);
    this.policyId = feed.policyId;
    this.address = feed.address;
  }

  private expiry(reading: FxReading) {
    const reported = reading.report.expiresAtMs;
    const maximum = reading.report.observedAtMs + BigInt(this.input.deployment.feed.maxAgeMs);
    return reported < maximum ? reported : maximum;
  }

  private describe(reading: DirectSource): DirectReport {
    const { tokenName } = this.input.deployment.feed;
    const { observedAtMs, expiresAtMs, stableUsdMicros } = reading.report;
    let evidenceStatus: DirectReport["evidenceStatus"] = "absent";
    let observations: DirectReport["observations"] = [];
    if (reading.evidenceCount > 0) {
      evidenceStatus = "invalid";
      if (reading.evidenceCount === 1) {
        try {
          observations = readAdaPublisherEvidence(reading);
          evidenceStatus = "verified";
        } catch { /* The signed price remains readable without verified venue evidence. */ }
      }
    }
    return { outRef: outRef(reading.utxo), address: this.address, policyId: this.policyId, tokenName,
      usdMicros: stableUsdMicros, observedAtMs, reportedExpiresAtMs: expiresAtMs, expiresAtMs: this.expiry(reading),
      evidenceStatus, observations };
  }

  private async find(): Promise<DirectSource | undefined> {
    const current = await findFxOracle(this.input.provider, this.input.deployment.feed);
    return current && validateDirectReport(current);
  }

  async current(): Promise<DirectSource> {
    const current = await this.find();
    if (!current) throw new Error("The ADA/USD publisher output is missing.");
    return current;
  }

  async history(): Promise<ReportPoint[]> {
    const { provider, deployment } = this.input;
    const unit = this.policyId + deployment.feed.tokenName;
    const rows: unknown = await provider.get(`assets/${unit}/transactions?order=desc&count=36`);
    if (!Array.isArray(rows)) throw new Error("The indexer did not return ADA/USD publisher history.");
    const hashes = [...new Set<string>(rows.slice(0, 36).flatMap((row) =>
      typeof row?.tx_hash === "string" && /^[0-9a-f]{64}$/.test(row.tx_hash) ? [row.tx_hash] : []))];
    const points = new Map<bigint, ReportPoint>();
    for (let start = 0; start < hashes.length; start += 6) {
      const batch = await Promise.allSettled(hashes.slice(start, start + 6).map(async (hash) => {
        const outputs = (await provider.fetchUTxOs(hash)).filter((utxo) =>
          utxo.input.txHash === hash && utxo.output.address === this.address && utxo.output.amount.length === 2 &&
          lovelace(utxo) > 0n && hasAsset(utxo, unit));
        if (outputs.length !== 1 || !outputs[0].output.plutusData) return;
        const utxo = outputs[0];
        const { report } = validateDirectReport({ utxo, report: decodeFxReport(utxo.output.plutusData!) });
        return { at: report.observedAtMs, value: report.stableUsdMicros * USD_MICROS };
      }));
      for (const result of batch) {
        if (result.status === "fulfilled" && result.value && !points.has(result.value.at)) {
          points.set(result.value.at, result.value);
        }
      }
    }
    return [...points.values()].sort((a, b) => Number(a.at - b.at));
  }

  private async readComparison(config: PoolComparison): Promise<PoolComparisonReading> {
    if (!sameAsset(config.source.base, ADA) || !config.quoteSymbol ||
      !Number.isSafeInteger(config.quoteDecimals) || config.quoteDecimals < 0 || config.quoteDecimals > 19) {
      throw new Error("Invalid ADA pool comparison configuration.");
    }
    const { provider, network } = this.input;
    const pool = await readPool(provider, config.poolAddress, config.source);
    const ref = outRef(pool);
    if (this.comparison?.outRef === ref) return this.comparison;
    const tx = await provider.get(`txs/${pool.input.txHash}`);
    const seconds = tx?.block_time == null ? NaN : Number(tx.block_time);
    const slot = tx?.slot == null ? NaN : Number(tx.slot);
    const time = Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000
      : Number.isSafeInteger(slot) && slot >= 0 ? slotToBeginUnixTime(slot, networkConfig(network).slotConfig) : NaN;
    if (tx?.hash !== pool.input.txHash || tx.valid_contract === false || !Number.isSafeInteger(time) || time <= 0) {
      throw new Error("Could not confirm the pool comparison output's block time.");
    }
    const { price, baseReserve, quoteReserve } = samplePoolReserves(pool, config.source);
    return { outRef: ref, address: config.poolAddress, spot: price, baseReserve, quoteReserve,
      confirmedAtMs: BigInt(time), quoteSymbol: config.quoteSymbol, quoteDecimals: config.quoteDecimals };
  }

  async read(): Promise<DirectPriceReading> {
    const { provider, deployment } = this.input;
    // The comparison is informational. Its provider must never delay or disable the ADA/USD mark.
    if (deployment.comparison && !this.pollingComparison) {
      this.pollingComparison = true;
      void this.readComparison(deployment.comparison).then((value) => { this.comparison = value; },
        () => { this.comparison = null; }).finally(() => { this.pollingComparison = false; });
    }
    const [current, time] = await Promise.all([this.find(), chainTime(provider)]);
    const asOfMs = BigInt(time);
    const feed = current ? this.describe(current) : null;
    let status: FxStatus = current ? fxReportStatus(current.report, deployment.feed.maxAgeMs, asOfMs) : "missing";
    if (status === "live" && feed && asOfMs >= feed.expiresAtMs) status = "stale";
    return { kind: "direct", status, asOfMs, mark: status === "live" && feed ? feed.usdMicros * USD_MICROS : null,
      feed, comparison: this.comparison };
  }

  private async resolveTrade() {
    const current = await this.current();
    const range = await validityAtTip(this.input, 90_000, Number(this.expiry(current)));
    if (fxReportStatus(current.report, this.input.deployment.feed.maxAgeMs, BigInt(range.from), BigInt(range.until)) !== "live") {
      throw new Error("The ADA/USD report does not cover the transaction's full validity interval.");
    }
    return { current, range, price: current.report.stableUsdMicros * USD_MICROS };
  }

  async tradingPrice() {
    const { current, range, price } = await this.resolveTrade();
    return { utxo: current.utxo, range, price };
  }

  async priceProof() {
    const { current, range, price } = await this.resolveTrade();
    return { kind: "direct" as const, price, scale: PRICE_SCALE, range, feed: this.describe(current) };
  }

  async outageProof(): Promise<{ utxo: UTxO; range: Validity }> {
    const [current, range] = await Promise.all([this.current(), validityAtTip(this.input, 90_000)]);
    if (BigInt(range.from) < this.expiry(current) + BigInt(this.input.deployment.usd.outageMs)) {
      throw new Error("The ADA/USD report does not yet prove an outage of the configured duration.");
    }
    return { utxo: current.utxo, range };
  }
}
