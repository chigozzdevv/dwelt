import type { CandlestickData, UTCTimestamp, WhitespaceData } from "lightweight-charts";
import { useEffect, useState } from "react";
import type { PriceReading, ReportPoint } from "../src/index.js";
import { displayPrice } from "./market";

type MarkCandle = CandlestickData<UTCTimestamp> & { samples: number };
type ChartBucket = MarkCandle | (WhitespaceData<UTCTimestamp> & { samples?: never });
const maxBuckets = 1440;

export type ConfirmedMark = {
  confirmedAtMs: number; observedAtMs: number; expiresAtMs: number; usdMicros: number; output: string;
};
type Snapshot = { policyId: string; fetchedAtMs: number; reports: ConfirmedMark[]; stale: boolean };
type History = { reports: readonly ConfirmedMark[]; status: "loading" | "live" | "stale" | "unavailable" };
const loading: History = { reports: [], status: "loading" };
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function dweltSnapshot(payload: unknown, expectedPolicy?: string): Snapshot {
  const data = payload as Partial<Snapshot> & { kind?: unknown; network?: unknown } | null;
  if (data?.kind !== "dwelt-published-history" || !["devnet", "preprod", "preview"].includes(String(data.network)) ||
      typeof data.policyId !== "string" || !/^[0-9a-f]{56}$/.test(data.policyId) ||
      (expectedPolicy !== undefined && data.policyId !== expectedPolicy) || !positiveInteger(data.fetchedAtMs) ||
      typeof data.stale !== "boolean" || !Array.isArray(data.reports) || data.reports.length > maxBuckets) {
    throw new Error("Invalid Dwelt publication history.");
  }

  let confirmed = 0;
  let observed = 0;
  for (const report of data.reports) {
    if (!report || !positiveInteger(report.confirmedAtMs) || !positiveInteger(report.observedAtMs) ||
        !positiveInteger(report.expiresAtMs) || !positiveInteger(report.usdMicros) ||
        report.confirmedAtMs < confirmed || report.observedAtMs <= observed ||
        report.observedAtMs > report.confirmedAtMs || report.observedAtMs >= report.expiresAtMs ||
        typeof report.output !== "string" || !/^[0-9a-f]{64}#\d+$/.test(report.output)) {
      throw new Error("Invalid confirmed Dwelt mark.");
    }
    confirmed = report.confirmedAtMs;
    observed = report.observedAtMs;
  }

  return { policyId: data.policyId, reports: data.reports, fetchedAtMs: data.fetchedAtMs, stale: data.stale };
}

export function useDweltHistory(enabled: boolean, reading: PriceReading | null): History {
  const policy = reading?.kind === "direct" ? reading.feed?.policyId : undefined;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function poll() {
      try {
        const response = await fetch("/api/demo/dwelt-history", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
        });
        if (!response.ok) throw new Error("Dwelt history unavailable.");
        const result = dweltSnapshot(await response.json(), policy);
        if (controller.signal.aborted) return;
        setSnapshot(result);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
      }
      timer = window.setTimeout(poll, 15_000);
    }

    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [enabled, policy]);

  if (!enabled) return loading;
  if (snapshot && (policy === undefined || snapshot.policyId === policy)) {
    return { reports: snapshot.reports, status: failed || snapshot.stale ? "stale" : "live" };
  }
  return failed ? { reports: [], status: "unavailable" } : loading;
}

type ObservedPrice = [at: bigint, price: number];
const seconds = (ms: number) => Math.floor(ms / 1_000) as UTCTimestamp;
const usd = (report: ConfirmedMark) => report.usdMicros / 1_000_000;

export function reportLine(reports: readonly ConfirmedMark[], nowMs: number) {
  const points: { time: UTCTimestamp; value: number; gap?: boolean }[] = [];
  function append(time: UTCTimestamp, value: number, gap: boolean) {
    const point = { time, value, ...(gap && { gap }) };
    if (points.at(-1)?.time === time) points[points.length - 1] = point;
    else points.push(point);
  }
  for (const [index, report] of reports.entries()) {
    if (report.confirmedAtMs > nowMs) break;
    if (report.expiresAtMs <= report.confirmedAtMs) continue;
    const next = reports[index + 1];
    const until = Math.min(report.expiresAtMs, next?.confirmedAtMs ?? Infinity);
    const replaced = next && next.confirmedAtMs <= nowMs && next.expiresAtMs > next.confirmedAtMs &&
      seconds(next.confirmedAtMs) <= seconds(report.expiresAtMs);
    const value = usd(report);
    append(seconds(report.confirmedAtMs), value, false);
    if (!replaced) append(seconds(Math.min(nowMs, until)), value, nowMs >= until);
  }
  return points;
}

export function reportCandles(reports: readonly ConfirmedMark[], interval: number): ChartBucket[] {
  const observations = reports.flatMap<ObservedPrice>(report => report.expiresAtMs > report.confirmedAtMs
    ? [[BigInt(report.confirmedAtMs), usd(report)]] : []);
  return priceBuckets(observations, interval);
}

export function markCandles(points: readonly ReportPoint[], baseDecimals: number, interval: number): ChartBucket[] {
  const prices = new Map<bigint, number>();
  for (const { at, value } of points) {
    const price = displayPrice(value, baseDecimals);
    if (at > 0n && Number.isFinite(price) && price > 0) prices.set(at, price);
  }
  return priceBuckets([...prices].sort(([a], [b]) => Number(a - b)), interval);
}

function priceBuckets(observations: readonly ObservedPrice[], interval: number): ChartBucket[] {
  if (!observations.length) return [];

  const bucketTime = (at: bigint) => Math.floor(Number(at) / (interval * 1000)) * interval as UTCTimestamp;
  const last = bucketTime(observations[observations.length - 1][0]);
  const first = Math.max(bucketTime(observations[0][0]), last - (maxBuckets - 1) * interval);
  const buckets: ChartBucket[] = Array.from({ length: (last - first) / interval + 1 }, (_, i) => ({
    time: (first + i * interval) as UTCTimestamp,
  }));
  for (const [at, price] of observations) {
    const time = bucketTime(at);
    if (time < first) continue;
    const index = (time - first) / interval;
    const bar = buckets[index];
    if ("open" in bar) {
      bar.high = Math.max(bar.high, price);
      bar.low = Math.min(bar.low, price);
      bar.close = price;
      bar.samples++;
    } else {
      buckets[index] = { time, open: price, high: price, low: price, close: price, samples: 1 };
    }
  }
  return buckets;
}
