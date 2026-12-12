import type { UTCTimestamp } from "lightweight-charts";
import { useEffect, useState } from "react";
import { displayPrice, PRICE_SCALE } from "../src/price-scale.js";
import type { NativeChartSnapshot } from "../src/native-chart.js";
import { nativeRequests, type NativePair } from "./feed-requests";

const maxBuckets = 1440;
const archiveScale = PRICE_SCALE.toString();
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const seconds = (ms: number) => Math.floor(ms / 1_000) as UTCTimestamp;

export type NativeIdentity = { network: "devnet" | "preprod" | "preview"; policyId: string; feedName: string };
export type NativeObservation = {
  confirmedAtMs: number; observedAtMs: number; price: bigint; samplePrice: bigint; depth?: bigint; reservesChanged?: boolean;
  twapAtConfirmation: bigint | null; effectiveWindowMs: number | null; output: string;
  continuityReset: boolean; freshnessGapBefore: { fromMs: number; toMs: number } | null;
};
export type NativeSnapshot = NativeIdentity & {
  status: NativeChartSnapshot["status"]; points: readonly NativeObservation[]; maxStalenessMs: number;
  fetchedAtMs: number | null;
  retryAtMs?: number;
};
const integerText = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,77}$/.test(value);
const timestamp = (value: unknown): value is string => integerText(value) && positiveInteger(Number(value)) && Number(value) <= 8.64e15;

export function nativeSnapshot(payload: unknown, identity: NativeIdentity): NativeSnapshot {
  const data = payload as NativeChartSnapshot | null;
  if (data?.kind !== "dwelt-native-history" || data.network !== identity.network ||
      !/^[0-9a-f]{56}$/.test(data.policyId) || !/^[0-9a-f]{56}$/.test(data.feedName) ||
      data.policyId !== identity.policyId || data.feedName !== identity.feedName || data.scale !== archiveScale ||
      !["loading", "empty", "live", "stale", "unavailable"].includes(data.status) || !timestamp(data.maxStalenessMs) ||
      (data.retryAtMs !== undefined && !timestamp(data.retryAtMs)) ||
      (data.fetchedAtMs !== null && !timestamp(data.fetchedAtMs)) || !Array.isArray(data.points) || data.points.length > maxBuckets) {
    throw new Error("Invalid native Dwelt history.");
  }
  let confirmed = 0;
  let observed = 0;
  const points = data.points.map(point => {
    const gap = point?.freshnessGapBefore;
    const suspended = point?.depth === "0" && point.price === "0" && point.samplePrice === "0" &&
      point.twapAtConfirmation === null && (confirmed === 0 || point.continuityReset);
    if (!point || !timestamp(point.confirmedAtMs) || !timestamp(point.observedAtMs) ||
        seconds(Number(point.confirmedAtMs)) <= seconds(confirmed) || Number(point.observedAtMs) <= observed ||
        Number(point.observedAtMs) > Number(point.confirmedAtMs) ||
        (!suspended && (!integerText(point.price) || !integerText(point.samplePrice) ||
          (point.depth !== undefined && !integerText(point.depth)))) ||
        (point.reservesChanged !== undefined && typeof point.reservesChanged !== "boolean") ||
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
      price: BigInt(point.price), depth: point.depth === undefined ? undefined : BigInt(point.depth), samplePrice: BigInt(point.samplePrice),
      twapAtConfirmation: point.twapAtConfirmation === null ? null : BigInt(point.twapAtConfirmation),
      effectiveWindowMs: point.effectiveWindowMs === null ? null : Number(point.effectiveWindowMs),
      freshnessGapBefore: gap === null ? null : { fromMs: Number(gap.fromMs), toMs: Number(gap.toMs) } };
  });
  return { network: identity.network, policyId: data.policyId, feedName: data.feedName, status: data.status, points,
    maxStalenessMs: Number(data.maxStalenessMs), fetchedAtMs: data.fetchedAtMs === null ? null : Number(data.fetchedAtMs),
    retryAtMs: data.retryAtMs === undefined ? undefined : Number(data.retryAtMs) };
}

export function useNativeHistory(identity?: NativeIdentity, pair: NativePair = "") {
  const [snapshot, setSnapshot] = useState<NativeSnapshot>();
  const [requesting, setRequesting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const network = identity?.network;
  const policyId = identity?.policyId;
  const feedName = identity?.feedName;
  useEffect(() => {
    if (!network || !policyId || !feedName) return;
    const expected = { network, policyId, feedName };
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    async function poll() {
      if (pending || document.hidden || controller.signal.aborted) return;
      window.clearTimeout(timer);
      pending = true;
      setRequesting(true);
      let delay = 15_000;
      try {
        const response = await nativeRequests[pair].history.read(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
        if (!response.ok) throw new Error("Native history unavailable.");
        const result = nativeSnapshot(await response.json(), expected);
        if (controller.signal.aborted) return;
        if (result.status === "loading") delay = 3_000;
        if (result.retryAtMs) delay = Math.min(300_000, Math.max(1_000, result.retryAtMs - Date.now()));
        setSnapshot(previous => {
          const unchanged = previous !== undefined && previous.network === network && previous.policyId === result.policyId && previous.feedName === result.feedName &&
            previous.points.length === result.points.length && previous.points.every((point, index) => {
              const next = result.points[index];
              return point.output === next.output && point.confirmedAtMs === next.confirmedAtMs && point.observedAtMs === next.observedAtMs &&
                point.price === next.price && point.depth === next.depth && point.reservesChanged === next.reservesChanged && point.samplePrice === next.samplePrice && point.twapAtConfirmation === next.twapAtConfirmation &&
                point.effectiveWindowMs === next.effectiveWindowMs && point.continuityReset === next.continuityReset &&
                point.freshnessGapBefore?.fromMs === next.freshnessGapBefore?.fromMs && point.freshnessGapBefore?.toMs === next.freshnessGapBefore?.toMs;
            });
          return unchanged ? { ...result, points: previous.points } : result;
        });
      } catch {
        if (controller.signal.aborted) return;
        setSnapshot(previous => {
          const matching = previous && previous.network === network && previous.policyId === policyId && previous.feedName === feedName ? previous : undefined;
          return { ...expected, maxStalenessMs: matching?.maxStalenessMs ?? 0,
            fetchedAtMs: matching?.fetchedAtMs ?? null, points: matching?.points ?? [],
            status: matching?.points.length ? "stale" : "unavailable" };
        });
      } finally {
        pending = false;
        if (!controller.signal.aborted) setRequesting(false);
      }
      timer = window.setTimeout(poll, delay);
    }
    void poll();
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [network, policyId, feedName, pair, attempt]);
  return { snapshot: snapshot?.network === network && snapshot?.policyId === policyId && snapshot?.feedName === feedName ? snapshot : undefined,
    requesting, retry: () => setAttempt(value => value + 1) };
}

type NativeLinePoint = { time: UTCTimestamp; value: number };
export type ChartPoint = { time: UTCTimestamp; value?: number };
export type PoolChartPoint = { timeMs: number; spot: bigint; twap: bigint | null };

export function seriesUpdate(previous: readonly ChartPoint[], next: readonly ChartPoint[]) {
  if (next.length < previous.length || next.length > previous.length + 1) return "replace";
  if (previous.some((point, index) => point.time !== next[index].time || point.value !== next[index].value)) return "replace";
  return previous.length === next.length ? "unchanged" : "append";
}

export function relativeBps(price: bigint, baseline: bigint): number {
  return Number(price - baseline) * 10_000 / Number(baseline);
}

export function nativeGrid(times: readonly UTCTimestamp[]): UTCTimestamp[] {
  if (!times.length) return [];
  const first = Math.min(...times);
  const last = Math.max(...times);
  const step = Math.max(30, Math.ceil((last - first) / maxBuckets / 30) * 30);
  const occupied = new Set(times.map(time => Math.floor((time - first) / step)));
  const grid = new Set(times);
  for (let index = 1; first + index * step < last; index++) {
    if (!occupied.has(index)) grid.add((first + index * step) as UTCTimestamp);
  }
  return [...grid].sort((left, right) => left - right);
}

function lineValue(baseDecimals: number, quoteDecimals: number, relativeTo: bigint | undefined, axisExponent: number) {
  const divisor = 10 ** axisExponent;
  return (price: bigint) => relativeTo ? relativeBps(price, relativeTo)
    : displayPrice(price, baseDecimals, quoteDecimals) / divisor;
}

export function poolLines(points: readonly PoolChartPoint[], baseDecimals: number, quoteDecimals = 6,
  relativeTo?: bigint, axisExponent = 0) {
  const valueOf = lineValue(baseDecimals, quoteDecimals, relativeTo, axisExponent);
  const samples: NativeLinePoint[] = [];
  const twaps: NativeLinePoint[][] = [];
  let average: NativeLinePoint[] | undefined;
  for (const point of points) {
    const time = seconds(point.timeMs);
    samples.push({ time, value: valueOf(point.spot) });
    if (point.twap === null) {
      average = undefined;
      continue;
    }
    if (!average) {
      average = [];
      twaps.push(average);
    }
    average.push({ time, value: valueOf(point.twap) });
  }
  return { samples, twaps };
}

export function nativeLines(points: readonly NativeObservation[], maxStalenessMs: number, baseDecimals: number,
  nowMs: number, quoteDecimals = 6, relativeTo?: bigint, axisExponent = 0) {
  const valueOf = lineValue(baseDecimals, quoteDecimals, relativeTo, axisExponent);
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
    if (!point.price) continue;
    const time = seconds(point.confirmedAtMs);
    samples.push({ time, value: valueOf(point.samplePrice) });
    const expires = point.observedAtMs + maxStalenessMs;
    if (expires > point.confirmedAtMs) {
      const value = valueOf(point.price);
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
      twapTrack.push({ time, value: valueOf(point.twapAtConfirmation) });
    } else if (twapTrack.length) {
      twaps.push(twapTrack); twapTrack = [];
    }
  }
  if (confirmedTrack.length) confirmed.push(confirmedTrack);
  if (twapTrack.length) twaps.push(twapTrack);
  return { samples, confirmed, twaps };
}
