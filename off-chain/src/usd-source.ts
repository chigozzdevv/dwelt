import type { FxReport } from "./fx.js";

export const DEFAULT_USD_MAX_AGE_MS = 15 * 60 * 1_000;
export const DEFAULT_ADA_MAX_AGE_MS = 120_000;
const MAX_SPREAD_BPS = 50;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_TIMESTAMP = BigInt(Number.MAX_SAFE_INTEGER);
const USDC_TRADE_URLS = {
  gemini: "https://api.gemini.com/v1/trades/usdcusd?limit_trades=5",
  bitstamp: "https://www.bitstamp.net/api/v2/transactions/usdcusd/?time=hour",
  kraken: "https://api.kraken.com/0/public/Trades?pair=USDCUSD&count=10",
};
const ADA_TRADE_URLS = {
  coinbase: "https://api.exchange.coinbase.com/products/ADA-USD/trades?limit=100",
  bitstamp: "https://www.bitstamp.net/api/v2/transactions/adausd/?time=hour",
  kraken: "https://api.kraken.com/0/public/Trades?pair=ADAUSD&count=100",
};
type UsdcVenue = keyof typeof USDC_TRADE_URLS;
type AdaVenue = keyof typeof ADA_TRADE_URLS;
type Venue = UsdcVenue | AdaVenue;
type TradePair = "USDC/USD" | "ADA/USD";

type TradeObservation<P extends TradePair, V extends Venue> = {
  venue: V;
  pair: P;
  tradeId: string;
  observedAtMs: bigint;
  usdMicros: bigint;
};

type TradeQuote<P extends TradePair, V extends Venue> = {
  report: FxReport;
  observations: readonly TradeObservation<P, V>[];
};

export type UsdTradeObservation = TradeObservation<"USDC/USD", UsdcVenue>;
export type AdaTradeObservation = TradeObservation<"ADA/USD", AdaVenue>;
export type LiveUsdQuote = TradeQuote<"USDC/USD", UsdcVenue>;
export type LiveAdaQuote = TradeQuote<"ADA/USD", AdaVenue>;

export type LiveUsdQuoteOptions = {
  maxAgeMs?: number;
  maxSpreadBps?: number;
  fetch?: typeof fetch;
  now?: () => number;
};
export type LiveAdaQuoteOptions = LiveUsdQuoteOptions & { notAfterMs?: number };

type QuoteMarket<P extends TradePair, V extends Venue> = {
  pair: P;
  urls: Record<V, string>;
  krakenKey: string;
  maxAgeMs: number;
};
const USDC_MARKET: QuoteMarket<"USDC/USD", UsdcVenue> = {
  pair: "USDC/USD", urls: USDC_TRADE_URLS, krakenKey: "USDCUSD", maxAgeMs: DEFAULT_USD_MAX_AGE_MS,
};
const ADA_MARKET: QuoteMarket<"ADA/USD", AdaVenue> = {
  pair: "ADA/USD", urls: ADA_TRADE_URLS, krakenKey: "ADAUSD", maxAgeMs: DEFAULT_ADA_MAX_AGE_MS,
};
type VenueRead<P extends TradePair, V extends Venue> = (
  { trade: TradeObservation<P, V> } | { unavailable: string }
) & { latestTimeMs?: bigint };

function tradeId(value: unknown): string {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== "string" || !/^[1-9][0-9]{0,29}$/.test(id)) {
    throw new Error("Missing trade ID.");
  }
  return id;
}

function usdMicros(value: unknown): bigint {
  const price = typeof value === "string" && /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(value);
  if (!price) throw new Error("Invalid USD trade price.");
  const [, whole, fraction = ""] = price;
  const padded = fraction.padEnd(7, "0");
  const micros = BigInt(whole + padded.slice(0, 6)) + (padded[6] >= "5" ? 1n : 0n);
  if (micros <= 0n) throw new Error("Invalid USD trade price.");
  return micros;
}

function tradeTime(timestamp: unknown): bigint {
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error("Invalid trade timestamp.");
  }
  return BigInt(timestamp);
}

function tradeObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a trade object.");
  return value as Record<string, unknown>;
}

function decodeTrade<P extends TradePair, V extends Venue>(
  pair: P, venue: V, value: unknown,
): TradeObservation<P, V> | undefined {
  if (venue === "kraken") {
    if (!Array.isArray(value) || typeof value[2] !== "number") throw new Error("Invalid Kraken trade.");
    const [price, , seconds, , , , id] = value;
    return {
      venue, pair, tradeId: tradeId(id), observedAtMs: tradeTime(Math.floor(seconds * 1_000)),
      usdMicros: usdMicros(price),
    };
  }
  const row = tradeObject(value);
  if (venue === "coinbase") {
    const time = row.time;
    if (typeof time !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(time)) {
      throw new Error("Invalid Coinbase trade timestamp.");
    }
    const observedAtMs = tradeTime(Date.parse(time));
    if (new Date(Number(observedAtMs)).toISOString().slice(0, 19) !== time.slice(0, 19)) {
      throw new Error("Invalid Coinbase trade timestamp.");
    }
    return { venue, pair, tradeId: tradeId(row.trade_id), observedAtMs, usdMicros: usdMicros(row.price) };
  }
  if (row.broken === true) return;
  if (venue === "gemini" && row.exchange !== "gemini") throw new Error("Unexpected exchange.");
  const timestamp = venue === "gemini" ? row.timestampms :
    typeof row.date === "string" && /^\d{1,13}$/.test(row.date) ? Number(row.date) * 1_000 : NaN;
  return {
    venue, pair, tradeId: tradeId(row.tid), observedAtMs: tradeTime(timestamp), usdMicros: usdMicros(row.price),
  };
}

async function latestTrade<P extends TradePair, V extends Venue>(
  market: QuoteMarket<P, V>, venue: V, request: typeof fetch, notAfterMs?: bigint,
): Promise<VenueRead<P, V>> {
  const { pair, urls, krakenKey } = market;
  const unavailable = (detail: string) => ({ unavailable: `${venue} ${pair} unavailable: ${detail}` });
  const url = urls[venue];
  const init: RequestInit = {
    headers: { accept: "application/json", "cache-control": "no-cache" },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  let response: Response;
  try {
    response = await request(url, init).catch((error: unknown) => {
      const cause = error instanceof TypeError ? error.cause : undefined;
      if (!(cause instanceof Error) || !("code" in cause) || (cause.code !== "EAI_AGAIN" && cause.code !== "ENOTFOUND")) {
        throw error;
      }
      return request(url, init);
    });
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) return unavailable(`HTTP ${response.status}.`);

  try {
    let rows: unknown = await response.json();
    if (venue === "kraken") {
      const envelope = tradeObject(rows);
      if (!Array.isArray(envelope.error)) throw new Error("Expected a Kraken error list.");
      if (envelope.error.length > 0) return unavailable("Exchange returned an error.");
      rows = tradeObject(envelope.result)[krakenKey];
    }
    if (!Array.isArray(rows)) throw new Error("Expected a trade list.");
    let latest: TradeObservation<P, V> | undefined;
    let latestTimeMs: bigint | undefined;
    for (const value of rows) {
      const trade = decodeTrade(pair, venue, value);
      if (!trade) continue;
      if (latestTimeMs === undefined || trade.observedAtMs > latestTimeMs) latestTimeMs = trade.observedAtMs;
      if (notAfterMs !== undefined && trade.observedAtMs > notAfterMs) continue;
      if (!latest || trade.observedAtMs > latest.observedAtMs ||
          (trade.observedAtMs === latest.observedAtMs && BigInt(trade.tradeId) > BigInt(latest.tradeId))) {
        latest = trade;
      }
    }
    return latest ? { trade: latest, latestTimeMs } : { ...unavailable("No usable trades."), latestTimeMs };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${venue} ${pair} market data: ${detail}`, { cause: error });
  }
}

function checkQuoteLimits(pair: TradePair, maxAgeMs: number, maxSpreadBps: number) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isSafeInteger(maxSpreadBps) || maxSpreadBps < 0 || maxSpreadBps > 10_000) {
    throw new Error(`Invalid ${pair} quote age or spread limit.`);
  }
}

function reportFromTrades<P extends TradePair, V extends Venue>(
  market: QuoteMarket<P, V>, observations: readonly TradeObservation<P, V>[], maxAgeMs: number, maxSpreadBps: number,
): FxReport {
  const { pair, urls } = market;
  checkQuoteLimits(pair, maxAgeMs, maxSpreadBps);
  const venues = new Set(observations.map(trade => trade.venue));
  if (venues.size < 2 || venues.size !== observations.length || [...venues].some(venue => !Object.hasOwn(urls, venue))) {
    throw new Error(`Expected one ${pair} trade per venue from at least two supported venues.`);
  }
  for (const trade of observations) {
    tradeId(trade.tradeId);
    if (trade.pair !== pair || typeof trade.usdMicros !== "bigint" || trade.usdMicros <= 0n ||
        typeof trade.observedAtMs !== "bigint" || trade.observedAtMs <= 0n || trade.observedAtMs > MAX_TIMESTAMP) {
      throw new Error(`Invalid ${trade.venue} ${pair} trade evidence.`);
    }
  }
  const prices = observations.map(trade => trade.usdMicros).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const low = prices[0];
  const high = prices[prices.length - 1];
  if ((high - low) * 10_000n > low * BigInt(maxSpreadBps)) {
    throw new Error(`${pair} venue trades diverge.`);
  }
  const observedAtMs = observations.reduce((oldest, trade) =>
    trade.observedAtMs < oldest ? trade.observedAtMs : oldest, observations[0].observedAtMs);
  const expiresAtMs = observedAtMs + BigInt(maxAgeMs);
  if (expiresAtMs > MAX_TIMESTAMP) throw new Error(`Invalid ${pair} quote expiration.`);
  const stableUsdMicros = prices.length === 2 ? (low + high + 1n) / 2n : prices[1];
  return { stableUsdMicros, observedAtMs, expiresAtMs };
}

async function readLiveQuote<P extends TradePair, V extends Venue>(
  market: QuoteMarket<P, V>, options: LiveAdaQuoteOptions,
): Promise<TradeQuote<P, V>> {
  const { pair, urls } = market;
  const { maxAgeMs = market.maxAgeMs, maxSpreadBps = MAX_SPREAD_BPS, fetch: request = fetch, now = Date.now, notAfterMs } = options;
  checkQuoteLimits(pair, maxAgeMs, maxSpreadBps);
  if (notAfterMs !== undefined && (!Number.isSafeInteger(notAfterMs) || notAfterMs <= 0)) {
    throw new Error(`Invalid ${pair} observation cutoff.`);
  }
  const cutoff = notAfterMs === undefined ? undefined : BigInt(notAfterMs);
  const venues = Object.keys(urls) as V[];
  const results = await Promise.all(venues.map(venue => latestTrade(market, venue, request, cutoff)));
  const checkedAt = now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0) throw new Error(`Invalid ${pair} quote clock.`);
  const nowMs = BigInt(checkedAt);
  const observations: TradeObservation<P, V>[] = [];
  const excluded: string[] = [];
  for (const [index, result] of results.entries()) {
    if (result.latestTimeMs !== undefined && result.latestTimeMs > nowMs) {
      throw new Error(`${venues[index]} ${pair} trade is in the future.`);
    }
    if ("unavailable" in result) {
      excluded.push(result.unavailable);
      continue;
    }
    const { trade } = result;
    if (nowMs - trade.observedAtMs >= BigInt(maxAgeMs)) {
      excluded.push(`${trade.venue} ${pair} trade is stale.`);
      continue;
    }
    observations.push(trade);
  }
  if (observations.length < 2) {
    throw new Error(`Need fresh ${pair} trades from at least two venues. ${excluded.join(" ")}`);
  }
  return { observations, report: reportFromTrades(market, observations, maxAgeMs, maxSpreadBps) };
}

export function reportFromUsdTrades(
  observations: readonly UsdTradeObservation[], maxAgeMs = DEFAULT_USD_MAX_AGE_MS, maxSpreadBps = MAX_SPREAD_BPS,
): FxReport {
  return reportFromTrades(USDC_MARKET, observations, maxAgeMs, maxSpreadBps);
}

export function reportFromAdaTrades(
  observations: readonly AdaTradeObservation[], maxAgeMs = DEFAULT_ADA_MAX_AGE_MS, maxSpreadBps = MAX_SPREAD_BPS,
): FxReport {
  return reportFromTrades(ADA_MARKET, observations, maxAgeMs, maxSpreadBps);
}

export function readLiveUsdQuote(options: LiveUsdQuoteOptions = {}): Promise<LiveUsdQuote> {
  return readLiveQuote(USDC_MARKET, options);
}

export function readLiveAdaQuote(options: LiveAdaQuoteOptions = {}): Promise<LiveAdaQuote> {
  return readLiveQuote(ADA_MARKET, options);
}
