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
const HISTORY_WINDOW_MS = 2n * 60n * 60_000n;
const HISTORY_PAGE_SIZE = 60;
const HISTORY_PAGES = 6;
const HISTORY_BATCH = 4;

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
  private readonly archivedReports = new Map<string, ReportPoint>();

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

  private async archivedReport(hash: string, unit: string) {
    const cached = this.archivedReports.get(hash);
    if (cached) return cached;
    const outputs = (await this.input.provider.fetchUTxOs(hash)).filter((utxo) =>
      utxo.input.txHash === hash && utxo.output.address === this.address && utxo.output.amount.length === 2 &&
      lovelace(utxo) > 0n && hasAsset(utxo, unit));
    const output = outputs[0];
    if (outputs.length !== 1 || !output.output.plutusData) return;
    let report: FxReading["report"];
    try {
      report = validateDirectReport({ utxo: output, report: decodeFxReport(output.output.plutusData) }).report;
    } catch { return; }
    const point = { at: report.observedAtMs, value: report.stableUsdMicros * USD_MICROS };
    if (this.archivedReports.size >= HISTORY_PAGE_SIZE * HISTORY_PAGES) {
      this.archivedReports.delete(this.archivedReports.keys().next().value!);
    }
    this.archivedReports.set(hash, point);
    return point;
  }

  private async archivedBatch(hashes: string[], unit: string) {
    const results = await Promise.allSettled(hashes.map(hash => this.archivedReport(hash, unit)));
    if (results.every(result => result.status === "rejected")) throw results[0].reason;
    const points: ReportPoint[] = [];
    for (const [index, result] of results.entries()) {
      const point = result.status === "fulfilled" ? result.value
        : await this.archivedReport(hashes[index], unit).catch(() => undefined);
      if (point) points.push(point);
    }
    return points;
  }

  async history(onBatch?: (points: ReportPoint[]) => void, signal?: AbortSignal): Promise<ReportPoint[]> {
    const { provider, deployment, network } = this.input;
    const unit = this.policyId + deployment.feed.tokenName;
    const local = (typeof network === "string" ? network : network.name) === "devnet";
    const points = new Map<bigint, ReportPoint>();
    const visited = new Set<string>();
    let cutoff: bigint | undefined;
    let reachedCutoff = false;
    for (let page = 1; page <= HISTORY_PAGES; page++) {
      signal?.throwIfAborted();
      const rows: unknown = await provider.get(`assets/${unit}/transactions?order=desc&count=${HISTORY_PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(rows)) throw new Error("The indexer did not return ADA/USD publisher history.");
      const hashes: string[] = [];
      for (const row of rows.slice(0, HISTORY_PAGE_SIZE)) {
        const hash = row?.tx_hash;
        if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && !visited.has(hash)) {
          visited.add(hash);
          hashes.push(hash);
        }
      }
      for (let start = 0; start < hashes.length && !reachedCutoff; start += HISTORY_BATCH) {
        signal?.throwIfAborted();
        const group = hashes.slice(start, start + HISTORY_BATCH);
        const needsNetwork = group.some(hash => !this.archivedReports.has(hash));
        const started = Date.now();
        const reports = await this.archivedBatch(group, unit);
        signal?.throwIfAborted();
        const batch: ReportPoint[] = [];
        for (const point of reports) {
          cutoff ??= point.at - HISTORY_WINDOW_MS;
          if (point.at < cutoff) { reachedCutoff = true; continue; }
          if (!points.has(point.at)) {
            points.set(point.at, point);
            batch.push(point);
          }
        }
        if (batch.length) onBatch?.(batch);
        const delay = 500 - (Date.now() - started);
        if (!local && needsNetwork && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      }
      if (reachedCutoff || hashes.length === 0 || rows.length < HISTORY_PAGE_SIZE) break;
    }
    signal?.throwIfAborted();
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
