import { expect, it, vi } from "vitest";
import { DEFAULT_USD_MAX_AGE_MS, readLiveUsdQuote, reportFromUsdTrades } from "./usd-source.js";

const NOW = 1_796_951_700_000;
const geminiTrade = { timestampms: NOW - 52_012, tid: 2840141040289990, price: "0.9997435", exchange: "gemini" };
const bitstampTrade = { date: String(NOW / 1_000 - 60), tid: "698169934", price: "0.999771" };

function venueResponses(gemini: unknown = [geminiTrade], bitstamp: unknown = [bitstampTrade]) {
  return vi.fn<typeof fetch>(async (request) => {
    const url = new URL(String(request));
    const result = url.hostname === "api.gemini.com" ? gemini : bitstamp;
    return result instanceof Response ? result : Response.json(result);
  });
}

it("uses the latest executed trades, their midpoint in USD micros, and the older timestamp", async () => {
  const fetch = venueResponses([
    { ...geminiTrade, tid: 1, timestampms: NOW - 90_000, price: "0.95" },
    { ...geminiTrade, tid: 2, timestampms: NOW - 1, broken: true },
    geminiTrade,
  ]);
  const quote = await readLiveUsdQuote({ fetch, now: () => NOW, maxAgeMs: 90_000 });
  expect(quote).toEqual({
    report: { stableUsdMicros: 999_758n, observedAtMs: BigInt(NOW - 60_000), expiresAtMs: BigInt(NOW + 30_000) },
    observations: [
      { venue: "gemini", pair: "USDC/USD", tradeId: String(geminiTrade.tid), observedAtMs: BigInt(NOW - 52_012), usdMicros: 999_744n },
      { venue: "bitstamp", pair: "USDC/USD", tradeId: bitstampTrade.tid, observedAtMs: BigInt(NOW - 60_000), usdMicros: 999_771n },
    ],
  });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://api.gemini.com/v1/trades/usdcusd?limit_trades=5",
    "https://www.bitstamp.net/api/v2/transactions/usdcusd/?time=hour",
  ]);
});

it("keeps the timestamps on repeated snapshots and fails at the expiry boundary", async () => {
  const fetch = venueResponses();
  const options = { fetch, maxAgeMs: 90_000, now: () => NOW };
  const first = await readLiveUsdQuote(options);
  expect(await readLiveUsdQuote({ ...options, now: () => NOW + 29_999 })).toEqual(first);
  await expect(readLiveUsdQuote({ ...options, now: () => NOW + 30_000 })).rejects.toThrow(/bitstamp.*stale/);
});

it("refuses future executions", async () => {
  const fetch = venueResponses([{ ...geminiTrade, timestampms: NOW + 1 }]);
  await expect(readLiveUsdQuote({ fetch, now: () => NOW })).rejects.toThrow(/gemini.*in the future/);
});

it("requires both venues and refuses malformed market data", async () => {
  await expect(readLiveUsdQuote({ fetch: venueResponses([], [bitstampTrade]), now: () => NOW }))
    .rejects.toThrow(/gemini.*unavailable/);
  await expect(readLiveUsdQuote({ fetch: venueResponses([geminiTrade], new Response(null, { status: 503 })), now: () => NOW }))
    .rejects.toThrow(/bitstamp.*HTTP 503/);
  await expect(readLiveUsdQuote({
    fetch: venueResponses([{ ...geminiTrade, price: "1e0" }]), now: () => NOW,
  })).rejects.toThrow(/Invalid USD trade price/);
});

it("detects venue divergence and preserves a well-supported depeg", async () => {
  const discountedTrade = { ...geminiTrade, price: "0.92" };
  await expect(readLiveUsdQuote({ fetch: venueResponses([discountedTrade]), now: () => NOW }))
    .rejects.toThrow(/trades diverge/);
  const quote = await readLiveUsdQuote({
    fetch: venueResponses([discountedTrade], [{ ...bitstampTrade, price: "0.9204" }]), now: () => NOW,
  });
  expect(quote.report.stableUsdMicros).toBe(920_200n);
});

it("recalculates the same report from normalized evidence in either order", async () => {
  const quote = await readLiveUsdQuote({ fetch: venueResponses(), now: () => NOW });
  const reversed = [...quote.observations].reverse();
  expect(reportFromUsdTrades(reversed)).toEqual(quote.report);
  expect(quote.report.expiresAtMs - quote.report.observedAtMs).toBe(BigInt(DEFAULT_USD_MAX_AGE_MS));
  expect(() => reportFromUsdTrades([reversed[0], reversed[0]])).toThrow(/one USDC\/USD trade/);
});

it("retries one DNS failure against the same exchange", async () => {
  const dnsError = Object.assign(new Error("DNS lookup failed"), { code: "EAI_AGAIN" });
  const fetch = venueResponses().mockRejectedValueOnce(new TypeError("fetch failed", { cause: dnsError }));
  const quote = await readLiveUsdQuote({ fetch, now: () => NOW });
  expect(quote.observations).toHaveLength(2);
  expect(String(fetch.mock.calls[2][0])).toBe(String(fetch.mock.calls[0][0]));
});
