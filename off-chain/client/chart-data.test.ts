import { expect, it } from "vitest";
import { markCandles, marketSnapshot } from "./chart-data";

const mark = (seconds: number, micros: number) => ({
  at: BigInt(seconds) * 1000n, value: BigInt(micros) * 1_000_000n,
});

it("uses distinct source times for OHLC and preserves empty minutes", () => {
  const first = mark(61, 125260);
  const bars = markCandles([mark(245, 125320), mark(97, 125310), first, mark(72, 125250),
    mark(80, 125370), first], 6, 60);
  expect(bars).toEqual([
    { time: 60, open: 0.125260, high: 0.125370, low: 0.125250, close: 0.125310, samples: 4 },
    { time: 120 }, { time: 180 },
    { time: 240, open: 0.125320, high: 0.125320, low: 0.125320, close: 0.125320, samples: 1 },
  ]);
});

it("bounds gaps after a long outage and skips invalid reports", () => {
  expect(markCandles([mark(1, 0)], 6, 15)).toEqual([]);
  const bars = markCandles([mark(15, 124000), mark(15_000_000, 125320)], 6, 15);
  expect(bars).toHaveLength(1440);
  expect(bars[0]).toEqual({ time: 15_000_000 - 1439 * 15 });
  expect(bars.at(-1)).toMatchObject({ time: 15_000_000, samples: 1 });
});

it("preserves the exchange open, high, low and close independently of Dwelt marks", () => {
  const candle = { time: 120, open: 0.12, high: 0.15, low: 0.11, close: 0.14, volume: 20, closed: true };
  const payload = {
    kind: "exchange-market-history", venue: "coinbase", pair: "ADA/USD", intervalSeconds: 60,
    fetchedAtMs: 310_000, stale: false, candles: [candle, { ...candle, time: 300, closed: false }],
  };
  expect(marketSnapshot(payload, 60).candles).toEqual(payload.candles);
  expect(() => marketSnapshot(payload, 300)).toThrow(/invalid/i);
  expect(() => marketSnapshot({ ...payload, candles: [{ ...candle, low: 0.13 }] }, 60)).toThrow(/candlestick/i);
});
