import { Agent } from "undici";
import { publisherDnsLookup } from "./venue-fetch.js";

const SOURCE = "https://api.exchange.coinbase.com/products/ADA-USD/candles";
const MAX_BUCKETS = 300;
const MAX_RANGE_MS = 7 * 24 * 60 * 60_000;
const DNS_FALLBACK_RECHECK_MS = 5 * 60_000;
const INTERVALS = [60, 300, 900, 3600] as const;

export type MarketInterval = typeof INTERVALS[number];
export type MarketCandle = { time: number; open: number; high: number; low: number; close: number; volume: number; closed: boolean };
export function isMarketInterval(interval: number): interval is MarketInterval {
  return (INTERVALS as readonly number[]).includes(interval);
}

let dispatcher: Agent | undefined;
let preferDnsUntil = 0;

async function requestCoinbase(url: URL, selectedFetch: typeof fetch | undefined) {
  const request = (agent?: Agent) => {
    const options = {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      redirect: "error", signal: AbortSignal.timeout(8_000),
      ...(agent && { dispatcher: agent }),
    } as unknown as RequestInit;
    return (selectedFetch ?? fetch)(url, options);
  };
  if (selectedFetch) return request();
  const overDns = () => request(dispatcher ??= new Agent({
    connect: { lookup: publisherDnsLookup(), rejectUnauthorized: true },
    keepAliveTimeout: 5_000, keepAliveMaxTimeout: 5_000,
  }));
  if (process.env.DWELT_EXCHANGE_DOH === "1" || Date.now() < preferDnsUntil) return overDns();
  try {
    return await request();
  } catch (error) {
    const { name, cause } = error as Error;
    const code = (cause as { code?: string })?.code;
    if (name !== "TimeoutError" && name !== "AbortError" && code !== "ENOTFOUND" && code !== "EAI_AGAIN") throw error;
    const response = await overDns();
    if (response.ok) preferDnsUntil = Date.now() + DNS_FALLBACK_RECHECK_MS;
    return response;
  }
}

export async function readCoinbaseCandles(
  fromMs: number, toMs: number, intervalSeconds: MarketInterval,
  options: { asOfMs?: number; fetch?: typeof fetch } = {},
): Promise<MarketCandle[]> {
  const { asOfMs = Date.now(), fetch: selectedFetch } = options;
  const step = intervalSeconds * 1_000;
  if (!isMarketInterval(intervalSeconds) || !Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) ||
      fromMs <= 0 || fromMs % step || toMs % 1_000 || fromMs >= toMs || toMs - fromMs > MAX_RANGE_MS ||
      !Number.isSafeInteger(asOfMs) || toMs - 1_000 > asOfMs) throw new RangeError("Invalid Coinbase ADA/USD candle interval or range.");

  const candles = new Map<number, MarketCandle>();
  for (let start = fromMs; start < toMs; start += MAX_BUCKETS * step) {
    const end = Math.min(toMs, start + MAX_BUCKETS * step);
    const url = new URL(SOURCE);
    url.search = new URLSearchParams({
      granularity: String(intervalSeconds), start: new Date(start).toISOString(), end: new Date(end - 1_000).toISOString(),
    }).toString();
    const response = await requestCoinbase(url, selectedFetch);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Coinbase returned HTTP ${response.status} for ADA/USD candles.`);
    }
    const rows = await response.json() as unknown;
    if (!Array.isArray(rows)) throw new Error("Coinbase returned invalid ADA/USD candle data.");
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 6) throw new Error("Coinbase returned an invalid ADA/USD candle.");
      const [time, low, high, open, close, volume] = row;
      if (!Number.isSafeInteger(time) || time % intervalSeconds) throw new Error("Coinbase returned an invalid candle time.");
      const timeMs = time * 1_000;
      if (timeMs < start || timeMs >= end) continue;
      if (![low, high, open, close, volume].every(Number.isFinite) || low <= 0 || volume < 0 ||
          high < low || open < low || open > high || close < low || close > high) {
        throw new Error(`Coinbase returned invalid OHLC or volume at ${time}.`);
      }
      candles.set(time, { time, open, high, low, close, volume, closed: timeMs + step <= asOfMs });
    }
  }
  return [...candles.values()].sort((a, b) => a.time - b.time);
}
