import { expect, it, vi } from "vitest";
import { marketCandleCache, readCoinbaseCandles } from "./market-history.js";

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

it("coalesces concurrent refreshes, updates the open candle, and marks a bounded cached response stale", async () => {
  let now = base + 4_000;
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([row(base - 2 * minute), row(base)]))
    .mockResolvedValueOnce(Response.json([row(base, 0.124)]))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  const market = marketCandleCache(request, () => now);
  const pending = market(60);
  expect(market(60)).toBe(pending);
  expect(await pending).toMatchObject({
    intervalSeconds: 60, stale: false,
    candles: [{ close: 0.12345, closed: true }, { close: 0.12345, closed: false }],
  });
  expect(await market(60)).toEqual(await pending);
  now += 15_000;
  expect(await market(60)).toEqual(await pending);
  expect(request).toHaveBeenCalledTimes(1);

  now += 15_000;
  const update = await market(60);
  expect(update.candles).toMatchObject([{ close: 0.12345, closed: true }, { close: 0.124, closed: false }]);
  expect(new URL(String(request.mock.calls[1][0])).searchParams.get("start")).toBe(new Date(base - minute).toISOString());
  now += 30_000;
  expect(await market(60)).toEqual({ ...update, stale: true });
  const expiry = update.fetchedAtMs + 5 * 60_000;
  now = expiry - 1;
  expect(await market(60)).toEqual({ ...update, stale: true });
  const calls = request.mock.calls.length;
  now = expiry;
  await expect(market(60)).rejects.toThrow(/cached Coinbase.*expired/);
  expect(request).toHaveBeenCalledTimes(calls);
  now += 30_000;
  await expect(market(60)).rejects.toThrow(/HTTP 503/);
});
