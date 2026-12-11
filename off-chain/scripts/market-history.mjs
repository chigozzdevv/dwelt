import { parseArgs } from "node:util";

const MARKET_URL = "https://api.exchange.coinbase.com/products/ADA-USD/candles";
const MINUTE_MS = 60_000;
const MAX_REQUEST_BUCKETS = 300;
const MAX_RANGE_MS = 7 * 24 * 60 * MINUTE_MS;
const USAGE = "node off-chain/scripts/market-history.mjs --from YYYY-MM-DDTHH:MM:00Z --to YYYY-MM-DDTHH:MM:00Z";

function minuteBoundary(input, flag) {
  const time = Date.parse(input);
  if (!Number.isFinite(time) || time % MINUTE_MS ||
      new Date(time).toISOString() !== input.replace(/(?:\.000)?Z$/, ".000Z")) {
    throw new Error(`${flag} must be an exact UTC minute in ISO 8601 format.`);
  }
  return time;
}

async function candlesFrom(from, to, dispatcher) {
  const candles = new Map();
  for (let start = from; start < to; start += MAX_REQUEST_BUCKETS * MINUTE_MS) {
    const end = Math.min(to, start + MAX_REQUEST_BUCKETS * MINUTE_MS);
    const url = new URL(MARKET_URL);
    url.search = new URLSearchParams({
      granularity: "60",
      start: new Date(start).toISOString(),
      end: new Date(end - 1_000).toISOString(),
    });
    const response = await fetch(url, {
      dispatcher, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Coinbase returned HTTP ${response.status} for ${url.searchParams.get("start")}.`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("Coinbase returned invalid candle data.");
    for (const row of rows) {
      if (!Array.isArray(row)) throw new Error("Coinbase returned an invalid candle.");
      const [time, low, high, open, close, volume] = row;
      if (!Number.isSafeInteger(time) || time % 60) throw new Error("Coinbase returned an invalid candle time.");
      if (time * 1_000 < start || time * 1_000 >= end) continue;
      if (![low, high, open, close, volume].every(Number.isFinite) || low <= 0 || volume < 0 ||
          open < low || open > high || close < low || close > high) {
        throw new Error(`Coinbase returned invalid OHLC or volume at ${time}.`);
      }
      candles.set(time, { time, open, high, low, close, volume });
    }
  }
  return [...candles.values()].sort((a, b) => a.time - b.time);
}

try {
  const { values } = parseArgs({
    options: { from: { type: "string" }, to: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) {
    console.log(USAGE);
  } else {
    const from = minuteBoundary(values.from, "--from");
    const to = minuteBoundary(values.to, "--to");
    const lastClosedMinute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
    if (from >= to || to > lastClosedMinute || to - from > MAX_RANGE_MS) {
      throw new Error("Choose a nonempty range of closed one-minute candles, up to seven days.");
    }
    let dispatcher;
    if (process.env.DWELT_EXCHANGE_DOH === "1") {
      const [{ Agent }, { publisherDnsLookup }] = await Promise.all([
        import("undici"), import("../dist/venue-fetch.js"),
      ]);
      dispatcher = new Agent({ connect: { lookup: publisherDnsLookup(), rejectUnauthorized: true } });
    }
    try {
      const candles = await candlesFrom(from, to, dispatcher);
      console.log(JSON.stringify({
        kind: "exchange-market-history", venue: "coinbase", pair: "ADA/USD", intervalSeconds: 60,
        from: new Date(from).toISOString(), to: new Date(to).toISOString(), candles,
      }, null, 2));
    } finally {
      await dispatcher?.close();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
