import { expect, it, vi } from "vitest";
import { readCoinbaseCandles } from "./market-history.js";

const base = Date.UTC(2026, 11, 11, 12);
const minute = 60_000;
const row = (atMs: number, close = 0.12345) => [atMs / 1_000, 0.121, 0.128, 0.123, close, 13];

it("backfills requested Coinbase buckets in chronological order without filling no-trade intervals", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([
    row(base + 2 * minute), row(base - minute), row(base), row(base + 3 * minute),
  ]));
  const candles = await readCoinbaseCandles(base, base + 2.5 * minute, 60, { asOfMs: base + 2.5 * minute, fetch: request });
  expect(candles.map(candle => [candle.time, candle.closed])).toEqual([
    [base / 1_000, true], [base / 1_000 + 120, false],
  ]);
  const [url, options] = request.mock.calls[0];
  expect(String(url)).toContain("https://api.exchange.coinbase.com/products/ADA-USD/candles?granularity=60");
  expect(options).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
});

it("splits longer history calls into Coinbase's documented 300-candle request ranges", async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([row(base - 2 * minute), row(base)]))
    .mockResolvedValueOnce(Response.json([row(base + 300 * minute)]));
  const end = base + 420 * minute;
  const candles = await readCoinbaseCandles(base, end, 60, { asOfMs: end, fetch: request });
  expect(candles).toHaveLength(2);
  const windows = request.mock.calls.map(([url]) => new URL(String(url)).searchParams);
  expect(windows[0].get("end")).toBe(new Date(base + 300 * minute - 1_000).toISOString());
  expect(windows[1].get("start")).toBe(new Date(base + 300 * minute).toISOString());
  expect(candles.every(candle => candle.closed)).toBe(true);
});

it("rejects malformed exchange OHLC rather than concealing a bad response", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([row(base, 0.5)]));
  await expect(readCoinbaseCandles(base, base + minute, 60, {
    asOfMs: base + minute, fetch: request,
  })).rejects.toThrow(/invalid OHLC/);
});
