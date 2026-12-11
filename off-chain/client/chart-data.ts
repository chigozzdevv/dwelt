import type { CandlestickData, UTCTimestamp, WhitespaceData } from "lightweight-charts";
import type { ReportPoint } from "../src/index.js";
import { displayPrice } from "./market";

type MarkCandle = CandlestickData<UTCTimestamp> & { samples: number };
type ChartBucket = MarkCandle | (WhitespaceData<UTCTimestamp> & { samples?: never });
const maxBuckets = 1440;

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
