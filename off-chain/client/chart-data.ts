import type { CandlestickData, UTCTimestamp, WhitespaceData } from "lightweight-charts";
import { useEffect, useState } from "react";
import type { PriceReading, ReportPoint } from "../src/index.js";
import type { NativeChartSnapshot } from "../src/native-chart.js";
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

export type NativeIdentity = { policyId: string; feedName: string };
export type NativeObservation = {
  confirmedAtMs: number; observedAtMs: number; price: bigint; samplePrice: bigint;
  twapAtConfirmation: bigint | null; effectiveWindowMs: number | null; output: string;
  continuityReset: boolean; freshnessGapBefore: { fromMs: number; toMs: number } | null;
};
export type NativeSnapshot = NativeIdentity & {
  status: NativeChartSnapshot["status"]; points: readonly NativeObservation[]; maxStalenessMs: number;
};
const integerText = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,77}$/.test(value);
const timestamp = (value: unknown): value is string => integerText(value) && positiveInteger(Number(value));

export function nativeSnapshot(payload: unknown, identity: NativeIdentity): NativeSnapshot {
  const data = payload as NativeChartSnapshot | null;
  if (data?.kind !== "dwelt-native-history" || !["devnet", "preprod", "preview"].includes(data.network) ||
      !/^[0-9a-f]{56}$/.test(data.policyId) || !/^[0-9a-f]{56}$/.test(data.feedName) ||
      data.policyId !== identity.policyId || data.feedName !== identity.feedName || data.scale !== "1000000000000" ||
      !["loading", "live", "stale", "unavailable"].includes(data.status) || !timestamp(data.maxStalenessMs) ||
      (data.fetchedAtMs !== null && !timestamp(data.fetchedAtMs)) || !Array.isArray(data.points) || data.points.length > maxBuckets) {
    throw new Error("Invalid native Dwelt history.");
  }
  let confirmed = 0;
  let observed = 0;
  const points = data.points.map(point => {
    const gap = point?.freshnessGapBefore;
    if (!point || !timestamp(point.confirmedAtMs) || !timestamp(point.observedAtMs) ||
        Number(point.confirmedAtMs) <= confirmed || Number(point.observedAtMs) <= observed ||
        Number(point.observedAtMs) > Number(point.confirmedAtMs) || !integerText(point.price) || !integerText(point.samplePrice) ||
        (point.twapAtConfirmation !== null && !integerText(point.twapAtConfirmation)) ||
        (point.effectiveWindowMs !== null && !timestamp(point.effectiveWindowMs)) ||
        (point.twapAtConfirmation === null) !== (point.effectiveWindowMs === null) ||
        typeof point.output !== "string" || !/^[0-9a-f]{64}#\d+$/.test(point.output) || typeof point.continuityReset !== "boolean" ||
        (gap !== null && (!gap || !timestamp(gap.fromMs) || !timestamp(gap.toMs) ||
          Number(gap.fromMs) >= Number(gap.toMs) || gap.toMs !== point.confirmedAtMs))) {
      throw new Error("Invalid native Dwelt observation.");
    }
    confirmed = Number(point.confirmedAtMs);
    observed = Number(point.observedAtMs);
    return { ...point, confirmedAtMs: confirmed, observedAtMs: observed,
      price: BigInt(point.price), samplePrice: BigInt(point.samplePrice),
      twapAtConfirmation: point.twapAtConfirmation === null ? null : BigInt(point.twapAtConfirmation),
      effectiveWindowMs: point.effectiveWindowMs === null ? null : Number(point.effectiveWindowMs),
      freshnessGapBefore: gap === null ? null : { fromMs: Number(gap.fromMs), toMs: Number(gap.toMs) } };
  });
  return { policyId: data.policyId, feedName: data.feedName, status: data.status, points,
    maxStalenessMs: Number(data.maxStalenessMs) };
}

export function useNativeHistory(identity?: NativeIdentity): NativeSnapshot | undefined {
  const [snapshot, setSnapshot] = useState<NativeSnapshot>();
  const policyId = identity?.policyId;
  const feedName = identity?.feedName;
  useEffect(() => {
    if (!policyId || !feedName) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function poll() {
      try {
        const response = await fetch("/api/demo/native-history", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (!response.ok) throw new Error("Native history unavailable.");
        const result = nativeSnapshot(await response.json(), { policyId: policyId!, feedName: feedName! });
        if (controller.signal.aborted) return;
        setSnapshot(previous => {
          const unchanged = previous?.policyId === result.policyId && previous.feedName === result.feedName &&
            previous.points.length === result.points.length && previous.points.every((point, index) => {
              const next = result.points[index];
              return point.output === next.output && point.confirmedAtMs === next.confirmedAtMs && point.observedAtMs === next.observedAtMs &&
                point.price === next.price && point.samplePrice === next.samplePrice && point.twapAtConfirmation === next.twapAtConfirmation &&
                point.effectiveWindowMs === next.effectiveWindowMs && point.continuityReset === next.continuityReset &&
                point.freshnessGapBefore?.fromMs === next.freshnessGapBefore?.fromMs && point.freshnessGapBefore?.toMs === next.freshnessGapBefore?.toMs;
            });
          return unchanged ? { ...result, points: previous.points } : result;
        });
      } catch {
        if (controller.signal.aborted) return;
        setSnapshot(previous => {
          const matching = previous && previous.policyId === policyId && previous.feedName === feedName ? previous : undefined;
          return { policyId: policyId!, feedName: feedName!, maxStalenessMs: matching?.maxStalenessMs ?? 0,
            points: matching?.points ?? [], status: matching?.points.length ? "stale" : "unavailable" };
        });
      }
      timer = window.setTimeout(poll, 15_000);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [policyId, feedName]);
  return snapshot?.policyId === policyId && snapshot?.feedName === feedName ? snapshot : undefined;
}

type NativeLinePoint = { time: UTCTimestamp; value: number };
export function nativeLines(points: readonly NativeObservation[], maxStalenessMs: number, baseDecimals: number, nowMs: number, quoteDecimals = 6) {
  const samples: NativeLinePoint[] = [];
  const confirmed: NativeLinePoint[][] = [];
  const twaps: NativeLinePoint[][] = [];
  let confirmedTrack: NativeLinePoint[] = [];
  let twapTrack: NativeLinePoint[] = [];
  const throughMs = Math.min(nowMs, points.at(-1)?.confirmedAtMs ?? nowMs);
  for (const [index, point] of points.entries()) {
    const previous = points[index - 1];
    const interrupted = point.continuityReset || point.freshnessGapBefore !== null ||
      (previous && previous.observedAtMs + maxStalenessMs < point.confirmedAtMs);
    if (interrupted) {
      if (confirmedTrack.length) confirmed.push(confirmedTrack);
      if (twapTrack.length) twaps.push(twapTrack);
      confirmedTrack = []; twapTrack = [];
    }
    const time = seconds(point.confirmedAtMs);
    samples.push({ time, value: displayPrice(point.samplePrice, baseDecimals, quoteDecimals) });
    const expires = point.observedAtMs + maxStalenessMs;
    if (expires > point.confirmedAtMs) {
      const value = displayPrice(point.price, baseDecimals, quoteDecimals);
      confirmedTrack.push({ time, value });
      const next = points[index + 1];
      const until = Math.min(expires, next?.confirmedAtMs ?? throughMs, throughMs);
      if (until > point.confirmedAtMs && (!next || until < next.confirmedAtMs || next.continuityReset || next.freshnessGapBefore)) {
        const end = seconds(until);
        if (end > time) confirmedTrack.push({ time: end, value });
      }
    } else if (confirmedTrack.length) {
      confirmed.push(confirmedTrack); confirmedTrack = [];
    }
    if (point.twapAtConfirmation !== null && expires > point.confirmedAtMs) {
      twapTrack.push({ time, value: displayPrice(point.twapAtConfirmation, baseDecimals, quoteDecimals) });
    } else if (twapTrack.length) {
      twaps.push(twapTrack); twapTrack = [];
    }
  }
  if (confirmedTrack.length) confirmed.push(confirmedTrack);
  if (twapTrack.length) twaps.push(twapTrack);
  return { samples, confirmed, twaps };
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
