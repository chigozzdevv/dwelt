import { expect, it, vi } from "vitest";
import {
  DEFAULT_ADA_MAX_AGE_MS, DEFAULT_USD_MAX_AGE_MS, isTradeSourceUrl, readLiveAdaQuote, readLiveMajorUsdQuote, readLiveUsdQuote,
  reportFromAdaTrades, reportFromMajorUsdTrades, reportFromUsdTrades,
} from "./usd-source.js";

const NOW = 1_796_951_700_000;
const geminiTrade = { timestampms: NOW - 52_012, tid: 2840141040289990, price: "0.9997435", exchange: "gemini" };
const bitstampTrade = { date: String(NOW / 1_000 - 60), tid: "698169934", price: "0.999771" };
const KRAKEN_MS = NOW - 40_124;
const krakenRow = ["0.99979900", "5.00000000", NOW / 1_000 - 40.123456, "s", "m", "", 25101755];

function krakenTrades(rows: unknown[] = [krakenRow]) {
  return { error: [], result: { USDCUSD: rows, last: "1796951659876544000" } };
}

function venueResponses(gemini: unknown = [geminiTrade], bitstamp: unknown = [bitstampTrade], kraken: unknown = krakenTrades([])) {
  const responses: Record<string, unknown> = { "api.gemini.com": gemini, "www.bitstamp.net": bitstamp, "api.kraken.com": kraken };
  return vi.fn<typeof fetch>(async (request) => {
    const url = new URL(String(request));
    const result = responses[url.hostname];
    if (result instanceof Error) throw result;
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
    "https://api.kraken.com/0/public/Trades?pair=USDCUSD&count=10",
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
  const fetch = venueResponses([{ ...geminiTrade, timestampms: NOW + 1 }], [bitstampTrade], krakenTrades());
  await expect(readLiveUsdQuote({ fetch, now: () => NOW })).rejects.toThrow(/gemini.*in the future/);
});

it("requires a two-venue minimum and refuses malformed market data even with a quorum", async () => {
  await expect(readLiveUsdQuote({ fetch: venueResponses([], [bitstampTrade]), now: () => NOW }))
    .rejects.toThrow(/gemini.*unavailable/);
  await expect(readLiveUsdQuote({ fetch: venueResponses([geminiTrade], new Response(null, { status: 503 })), now: () => NOW }))
    .rejects.toThrow(/bitstamp.*HTTP 503/);
  await expect(readLiveUsdQuote({
    fetch: venueResponses([{ ...geminiTrade, price: "1e0" }], [bitstampTrade], krakenTrades()), now: () => NOW,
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

it("uses the median of three fresh agreeing venues and checks any divergent venue", async () => {
  const earlier = ["0.98500000", "5.00", NOW / 1_000 - 50, "b", "m", "", 25101754];
  const quote = await readLiveUsdQuote({
    fetch: venueResponses([geminiTrade], [bitstampTrade], krakenTrades([krakenRow, earlier])), now: () => NOW,
  });
  expect(quote.report.stableUsdMicros).toBe(999_771n);
  expect(quote.report.observedAtMs).toBe(BigInt(NOW - 60_000));
  expect(quote.observations[2]).toEqual({
    venue: "kraken", pair: "USDC/USD", tradeId: "25101755", observedAtMs: BigInt(KRAKEN_MS), usdMicros: 999_799n,
  });
  const divergentKraken = krakenTrades([["0.98", ...krakenRow.slice(1)]]);
  const fetch = venueResponses([geminiTrade], [bitstampTrade], divergentKraken);
  await expect(readLiveUsdQuote({ fetch, now: () => NOW })).rejects.toThrow(/trades diverge/);
});

it("keeps two fresh contributing trades when a third venue is stale or unreachable", async () => {
  const staleBitstamp = { ...bitstampTrade, date: String(NOW / 1_000 - 90), price: "0.80" };
  for (const bitstamp of [[staleBitstamp], new TypeError("connection failed")]) {
    const fetch = venueResponses([geminiTrade], bitstamp, krakenTrades());
    const quote = await readLiveUsdQuote({ fetch, now: () => NOW, maxAgeMs: 90_000 });
    expect(quote.observations.map(({ venue }) => venue)).toEqual(["gemini", "kraken"]);
    expect(quote.report).toEqual({
      stableUsdMicros: 999_772n,
      observedAtMs: BigInt(NOW - 52_012),
      expiresAtMs: BigInt(NOW - 52_012 + 90_000),
    });
  }
});

it("recalculates the same report from normalized evidence in either order", async () => {
  const quote = await readLiveUsdQuote({ fetch: venueResponses(), now: () => NOW });
  const reversed = [...quote.observations].reverse();
  expect(reportFromUsdTrades(reversed)).toEqual(quote.report);
  expect(quote.report.expiresAtMs - quote.report.observedAtMs).toBe(BigInt(DEFAULT_USD_MAX_AGE_MS));
  expect(() => reportFromUsdTrades([reversed[0], reversed[0]])).toThrow(/one USDC\/USD trade per venue/);
});

it("retries one DNS failure against the same exchange", async () => {
  const dnsError = Object.assign(new Error("DNS lookup failed"), { code: "EAI_AGAIN" });
  const fetch = venueResponses().mockRejectedValueOnce(new TypeError("fetch failed", { cause: dnsError }));
  const quote = await readLiveUsdQuote({ fetch, now: () => NOW });
  expect(quote.observations).toHaveLength(2);
  expect(String(fetch.mock.calls[3][0])).toBe(String(fetch.mock.calls[0][0]));
});

const adaCoinbase = {
  trade_id: 172989516, time: new Date(NOW - 12_234).toISOString().replace("Z", "451Z"), price: "0.12497000",
};
const adaBitstamp = { date: String(NOW / 1_000 - 30), tid: "698189518", price: "0.12489" };
const adaKraken = ["0.124950", "5.00000000", NOW / 1_000 - 21.094822, "s", "m", "", 22325452];

function adaVenueResponses(coinbase: unknown[] = [adaCoinbase], bitstamp: unknown[] = [adaBitstamp], kraken: unknown[] = [adaKraken]) {
  const responses: Record<string, unknown> = {
    "api.exchange.coinbase.com": coinbase,
    "www.bitstamp.net": bitstamp,
    "api.kraken.com": { error: [], result: { ADAUSD: kraken, last: "1796951678905178000" } },
  };
  return vi.fn<typeof fetch>(async (request) => Response.json(responses[new URL(String(request)).hostname]));
}

it("prices ADA directly in USD from the three native execution payloads", async () => {
  const fetch = adaVenueResponses();
  const quote = await readLiveAdaQuote({ fetch, now: () => NOW });
  expect(quote.report).toEqual({
    stableUsdMicros: 124_950n, observedAtMs: BigInt(NOW - 30_000),
    expiresAtMs: BigInt(NOW - 30_000 + DEFAULT_ADA_MAX_AGE_MS),
  });
  expect(quote.observations).toEqual([
    { venue: "coinbase", pair: "ADA/USD", tradeId: "172989516", observedAtMs: BigInt(NOW - 12_234), usdMicros: 124_970n },
    { venue: "bitstamp", pair: "ADA/USD", tradeId: "698189518", observedAtMs: BigInt(NOW - 30_000), usdMicros: 124_890n },
    { venue: "kraken", pair: "ADA/USD", tradeId: "22325452", observedAtMs: BigInt(NOW - 21_095), usdMicros: 124_950n },
  ]);
  expect(reportFromAdaTrades([...quote.observations].reverse())).toEqual(quote.report);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://api.exchange.coinbase.com/products/ADA-USD/trades?limit=100",
    "https://www.bitstamp.net/api/v2/transactions/adausd/?time=hour",
    "https://api.kraken.com/0/public/Trades?pair=ADAUSD&count=100",
  ]);
});

it.each([
  { pair: "BTC/USD", symbol: "BTC", krakenPair: "XBTUSD", krakenKey: "XXBTZUSD", price: "48000.123456", micros: 48_000_123_456n },
  { pair: "ETH/USD", symbol: "ETH", krakenPair: "ETHUSD", krakenKey: "XETHZUSD", price: "1480.123456", micros: 1_480_123_456n },
] as const)("uses the exact $pair trades and rejects evidence relabeled to the other pair", async ({ pair, symbol, krakenPair, krakenKey, price, micros }) => {
  const urls = [
    `https://api.exchange.coinbase.com/products/${symbol}-USD/trades?limit=1000`,
    `https://www.bitstamp.net/api/v2/transactions/${symbol.toLowerCase()}usd/?time=hour`,
    `https://api.kraken.com/0/public/Trades?pair=${krakenPair}&count=1000`,
  ];
  const fetch = vi.fn<typeof fetch>().mockImplementation(async (request) => {
    const index = urls.indexOf(String(request));
    if (index === 0) return Response.json([{ ...adaCoinbase, price }, { ...adaCoinbase, trade_id: 172989515,
      time: new Date(NOW - 22_500).toISOString(), price }]);
    if (index === 1) return Response.json([{ ...adaBitstamp, price }]);
    if (index === 2) return Response.json({ error: [], result: { [krakenKey]: [[price, ...adaKraken.slice(1)]] } });
    throw new Error(`Unexpected trade URL ${request}`);
  });
  const quote = await readLiveMajorUsdQuote(pair, { fetch, now: () => NOW, notAfterMs: NOW - 20_000 });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(urls);
  expect(urls.every(isTradeSourceUrl)).toBe(true);
  expect(quote.report).toEqual({
    stableUsdMicros: micros, observedAtMs: BigInt(NOW - 30_000), expiresAtMs: BigInt(NOW - 30_000 + DEFAULT_ADA_MAX_AGE_MS),
  });
  expect(quote.observations.map(observation => [observation.pair, observation.tradeId])).toEqual([
    [pair, "172989515"], [pair, "698189518"], [pair, "22325452"],
  ]);
  const otherPair = pair === "BTC/USD" ? "ETH/USD" : "BTC/USD";
  expect(reportFromMajorUsdTrades(pair, quote.observations)).toEqual(quote.report);
  expect(() => reportFromMajorUsdTrades(otherPair, quote.observations)).toThrow(/trade evidence/);
});

it("selects trades through the chain cutoff without extending their original expiry", async () => {
  const earlierCoinbase = { ...adaCoinbase, trade_id: 172989515, time: new Date(NOW - 26_500).toISOString(), price: "0.12491" };
  const staleBitstamp = { ...adaBitstamp, date: String(NOW / 1_000 - 120) };
  const fetch = adaVenueResponses([adaCoinbase, earlierCoinbase], [staleBitstamp]);
  const options = { fetch, notAfterMs: NOW - 20_000, now: () => NOW };
  const quote = await readLiveAdaQuote(options);
  expect(quote.observations.map(({ tradeId }) => tradeId)).toEqual(["172989515", "22325452"]);
  expect(quote.report).toEqual({
    stableUsdMicros: 124_930n, observedAtMs: BigInt(NOW - 26_500), expiresAtMs: BigInt(NOW + 93_500),
  });
  expect(await readLiveAdaQuote({ ...options, now: () => NOW + 90_000 })).toEqual(quote);
  await expect(readLiveAdaQuote({ ...options, now: () => NOW + 93_500 })).rejects.toThrow(/coinbase.*stale/);
});

it("fails quorum with a future ADA venue and only one valid venue at the chain cutoff", async () => {
  const future = { ...adaCoinbase, time: new Date(NOW + 1).toISOString() };
  const fetch = adaVenueResponses([future], []);
  await expect(readLiveAdaQuote({ fetch, now: () => NOW, notAfterMs: NOW - 20_000 })).rejects.toThrow(/coinbase.*in the future/);
});

it("retries a timed out ADA/USD request with its own deadline", async () => {
  const fetch = adaVenueResponses().mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  const quote = await readLiveAdaQuote({ fetch, now: () => NOW });
  const coinbase = fetch.mock.calls.filter(([url]) => String(url).includes("coinbase"));
  expect(coinbase).toHaveLength(2);
  expect(coinbase[0][1]?.signal).toBeInstanceOf(AbortSignal);
  expect(coinbase[1][1]?.signal).not.toBe(coinbase[0][1]?.signal);
  expect(quote.observations).toHaveLength(3);
});

it("retries temporary HTTP errors while leaving rate-limited venues alone", async () => {
  const fetch = adaVenueResponses()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  const quote = await readLiveAdaQuote({ fetch, now: () => NOW });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(quote.observations.map(({ venue }) => venue)).toEqual(["coinbase", "kraken"]);
});

it("uses two corroborating ADA venues when a third has malformed or future data", async () => {
  const future = { ...adaCoinbase, time: new Date(NOW + 1).toISOString() };
  const malformed = { ...adaCoinbase, price: "unknown" };
  for (const coinbase of [future, malformed]) {
    const quote = await readLiveAdaQuote({ fetch: adaVenueResponses([coinbase]), now: () => NOW });
    expect(quote.observations.map(({ venue }) => venue)).toEqual(["bitstamp", "kraken"]);
    expect(quote.report.stableUsdMicros).toBe(124_920n);
  }
  await expect(readLiveAdaQuote({ fetch: adaVenueResponses([malformed], [], [adaKraken]), now: () => NOW }))
    .rejects.toThrow(/at least two venues.*Invalid coinbase/);
});

it("rejects valid but divergent ADA/USD evidence even when two venues agree", async () => {
  const fetch = adaVenueResponses(undefined, undefined, [["0.115", ...adaKraken.slice(1)]]);
  await expect(readLiveAdaQuote({ fetch, now: () => NOW })).rejects.toThrow(/trades diverge/);
});

it("can advance beyond an unchanged oldest venue using two newer trades", async () => {
  const quote = await readLiveAdaQuote({
    fetch: adaVenueResponses(), now: () => NOW, previousObservationMs: BigInt(NOW - 30_000),
  });
  expect(quote.observations.map(({ venue }) => venue)).toEqual(["coinbase", "kraken"]);
  expect(quote.report).toEqual({
    stableUsdMicros: 124_960n, observedAtMs: BigInt(NOW - 21_095),
    expiresAtMs: BigInt(NOW - 21_095 + DEFAULT_ADA_MAX_AGE_MS),
  });
  expect(reportFromAdaTrades(quote.observations)).toEqual(quote.report);
});

it("uses a fresher pair only when needed to leave enough time for publication", async () => {
  const old = { ...adaBitstamp, date: String(NOW / 1_000 - 100) };
  const options = { fetch: adaVenueResponses(undefined, [old]), now: () => NOW };
  expect((await readLiveAdaQuote({ ...options, minRemainingMs: 20_000 })).observations).toHaveLength(3);
  expect((await readLiveAdaQuote({ ...options, minRemainingMs: 90_000 })).observations.map(({ venue }) => venue))
    .toEqual(["coinbase", "kraken"]);
  expect((await readLiveAdaQuote({ ...options, minRemainingMs: 100_000 })).observations.map(({ venue }) => venue))
    .toEqual(["coinbase", "kraken"]);
  const limited = { ...options, fetch: adaVenueResponses(undefined, [old], []) };
  expect(await readLiveAdaQuote({ ...limited, minRemainingMs: 90_000 })).toEqual(await readLiveAdaQuote(limited));
});

it("checks an older eligible venue for disagreement before choosing the newer pair", async () => {
  const olderOutlier = { ...adaBitstamp, date: String(NOW / 1_000 - 110), price: "0.115" };
  const fetch = adaVenueResponses(undefined, [olderOutlier]);
  await expect(readLiveAdaQuote({
    fetch, now: () => NOW, previousObservationMs: BigInt(NOW - 110_000), minRemainingMs: 30_000,
  })).rejects.toThrow(/trades diverge/);
});
