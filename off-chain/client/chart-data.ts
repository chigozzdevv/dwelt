import type { CandlestickData, UTCTimestamp, WhitespaceData } from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import type { ReportPoint } from "../src/index.js";
import { displayPrice } from "./market";

type MarkCandle = CandlestickData<UTCTimestamp> & { samples: number };
type ChartBucket = MarkCandle | (WhitespaceData<UTCTimestamp> & { samples?: never });
const maxBuckets = 1440;

export type MarketCandle = CandlestickData<UTCTimestamp> & { volume: number; closed: boolean };
type MarketSnapshot = { candles: MarketCandle[]; fetchedAtMs: number; stale: boolean };
type MarketCandles = Pick<MarketSnapshot, "candles"> & {
  fetchedAtMs?: number;
  status: "loading" | "live" | "stale" | "unavailable";
};
const loading: MarketCandles = { candles: [], status: "loading" };

export function marketSnapshot(payload: unknown, interval: number): MarketSnapshot {
  const data = payload as Partial<MarketSnapshot> & {
    kind?: unknown; venue?: unknown; pair?: unknown; intervalSeconds?: unknown;
  } | null;
  if (data?.kind !== "exchange-market-history" || data.venue !== "coinbase" || data.pair !== "ADA/USD" ||
    data.intervalSeconds !== interval || !Number.isSafeInteger(data.fetchedAtMs) || !data.fetchedAtMs || data.fetchedAtMs <= 0 ||
    typeof data.stale !== "boolean" || !Array.isArray(data.candles) || !data.candles.length || data.candles.length > 300) {
    throw new Error("Invalid ADA/USD market history.");
  }

  let previous = 0;
  for (const candle of data.candles) {
    if (!candle || !Number.isSafeInteger(candle.time) || candle.time <= previous || candle.time % interval !== 0 ||
      ![candle.open, candle.high, candle.low, candle.close].every(price => Number.isFinite(price) && price > 0) ||
      candle.low > Math.min(candle.open, candle.close) || candle.high < Math.max(candle.open, candle.close) ||
      !Number.isFinite(candle.volume) || candle.volume < 0 || typeof candle.closed !== "boolean") {
      throw new Error("Invalid ADA/USD candlestick.");
    }
    previous = candle.time;
  }

  return { candles: data.candles, fetchedAtMs: data.fetchedAtMs, stale: data.stale };
}

export function useMarketCandles(enabled: boolean, interval: number): MarketCandles {
  const intervals = useRef(new Map<number, MarketCandles>());
  const [current, setCurrent] = useState<{ interval: number; result: MarketCandles }>();

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function poll() {
      let result: MarketCandles;
      try {
        const response = await fetch(`/api/demo/market-candles?interval=${interval}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
        });
        if (!response.ok) throw new Error("Market history unavailable.");
        const snapshot = marketSnapshot(await response.json(), interval);
        result = { candles: snapshot.candles, fetchedAtMs: snapshot.fetchedAtMs, status: snapshot.stale ? "stale" : "live" };
      } catch {
        const previous = intervals.current.get(interval);
        result = previous?.candles.length ? { ...previous, status: "stale" } : { candles: [], status: "unavailable" };
      }
      if (controller.signal.aborted) return;
      intervals.current.set(interval, result);
      setCurrent({ interval, result });
      timer = window.setTimeout(poll, result.status === "live" ? 15_000 : 25_000);
    }

    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [enabled, interval]);

  if (!enabled) return loading;
  if (current?.interval === interval) return current.result;
  return intervals.current.get(interval) ?? loading;
}

export function markCandles(points: readonly ReportPoint[], baseDecimals: number, interval: number): ChartBucket[] {
  const prices = new Map<bigint, number>();
  for (const { at, value } of points) {
    const price = displayPrice(value, baseDecimals);
    if (at > 0n && Number.isFinite(price) && price > 0) prices.set(at, price);
  }
  const observations = [...prices].sort(([a], [b]) => Number(a - b));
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
