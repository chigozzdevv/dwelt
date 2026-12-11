import type { FxReport } from "./fx.js";

export const DEFAULT_USD_MAX_AGE_MS = 15 * 60 * 1_000;
export const DEFAULT_ADA_MAX_AGE_MS = 120_000;
const MAX_SPREAD_BPS = 50;
const REQUEST_TIMEOUT_MS = 8_000;
const RETRY_TIMEOUT_MS = 4_000;
const RETRYABLE_HTTP = new Set([408, 500, 502, 503, 504]);
const RETRYABLE_NETWORK = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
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
export type MajorUsdPair = "BTC/USD" | "ETH/USD";
type TradePair = "USDC/USD" | "ADA/USD" | MajorUsdPair;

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
export type MajorUsdTradeObservation = TradeObservation<MajorUsdPair, AdaVenue>;
export type LiveUsdQuote = TradeQuote<"USDC/USD", UsdcVenue>;
export type LiveAdaQuote = TradeQuote<"ADA/USD", AdaVenue>;
export type LiveMajorUsdQuote = TradeQuote<MajorUsdPair, AdaVenue>;

export type LiveUsdQuoteOptions = {
  maxAgeMs?: number;
  maxSpreadBps?: number;
  fetch?: typeof fetch;
  now?: () => number;
};
export type LiveAdaQuoteOptions = LiveUsdQuoteOptions & {
  notAfterMs?: number;
  previousObservationMs?: bigint;
  minRemainingMs?: number;
};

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

function majorMarket(base: "BTC" | "ETH", krakenPair: string, krakenKey: string): QuoteMarket<MajorUsdPair, AdaVenue> {
  return { pair: `${base}/USD`, krakenKey, maxAgeMs: DEFAULT_ADA_MAX_AGE_MS, urls: {
    coinbase: `https://api.exchange.coinbase.com/products/${base}-USD/trades?limit=1000`,
    bitstamp: `https://www.bitstamp.net/api/v2/transactions/${base.toLowerCase()}usd/?time=hour`,
    kraken: `https://api.kraken.com/0/public/Trades?pair=${krakenPair}&count=1000`,
  } };
}

const MAJOR_MARKETS = {
  "BTC/USD": majorMarket("BTC", "XBTUSD", "XXBTZUSD"),
  "ETH/USD": majorMarket("ETH", "ETHUSD", "XETHZUSD"),
};
const TRADE_SOURCE_URLS = new Set<string>([
  ...Object.values(USDC_TRADE_URLS), ...Object.values(ADA_TRADE_URLS),
  ...Object.values(MAJOR_MARKETS).flatMap(market => Object.values(market.urls)),
]);

export function isTradeSourceUrl(url: string) {
  return TRADE_SOURCE_URLS.has(url);
}

export function isMajorUsdPair(pair: unknown): pair is MajorUsdPair {
  return typeof pair === "string" && Object.hasOwn(MAJOR_MARKETS, pair);
}

function getMajorMarket(pair: MajorUsdPair) {
  if (!isMajorUsdPair(pair)) throw new Error("Use BTC/USD or ETH/USD for a major USD feed.");
  return MAJOR_MARKETS[pair];
}

type VenueRead<P extends TradePair, V extends Venue> = (
  { trade: TradeObservation<P, V> } | { unavailable: string; invalid?: true }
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
  const { pair, urls } = market;
  const payload = await fetchTradePayload(urls[venue], request);
  if ("unavailable" in payload) return { unavailable: `${venue} ${pair} unavailable: ${payload.unavailable}` };
  return decodeVenueTrades(payload, market, venue, notAfterMs);
}

async function fetchTradePayload(url: string, request: typeof fetch): Promise<
  { data: unknown } | { malformed: SyntaxError } | { unavailable: string }
> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await request(url, {
        headers: { accept: "application/json", "cache-control": "no-cache" },
        redirect: "error",
        signal: AbortSignal.timeout(attempt === 0 ? REQUEST_TIMEOUT_MS : RETRY_TIMEOUT_MS),
      });
      if (response.ok) return { data: await response.json() };
      void response.body?.cancel().catch(() => undefined);
      if (attempt > 0 || !RETRYABLE_HTTP.has(response.status)) return { unavailable: `HTTP ${response.status}.` };
    } catch (error) {
      if (error instanceof SyntaxError) return { malformed: error };
      if (attempt > 0 || !retryableNetwork(error)) {
        return { unavailable: error instanceof Error ? error.message : String(error) };
      }
    }
  }
}

function retryableNetwork(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  const { cause } = error;
  return cause instanceof Error && "code" in cause && typeof cause.code === "string" && RETRYABLE_NETWORK.has(cause.code);
}

function decodeVenueTrades<P extends TradePair, V extends Venue>(
  payload: { data: unknown } | { malformed: SyntaxError }, { pair, krakenKey }: QuoteMarket<P, V>, venue: V, notAfterMs?: bigint,
): VenueRead<P, V> {
  try {
    if ("malformed" in payload) throw payload.malformed;
    let rows = payload.data;
    if (venue === "kraken") {
      const envelope = tradeObject(rows);
      if (!Array.isArray(envelope.error)) throw new Error("Expected a Kraken error list.");
      if (envelope.error.length > 0) return { unavailable: `${venue} ${pair} unavailable: Exchange returned an error.` };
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
    return latest ? { trade: latest, latestTimeMs } : { unavailable: `${venue} ${pair} unavailable: No usable trades.`, latestTimeMs };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { unavailable: `Invalid ${venue} ${pair} market data: ${detail}`, invalid: true };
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
  const direct = pair !== "USDC/USD";
  const { previousObservationMs, minRemainingMs = 0 } = direct ? options : {};
  checkQuoteLimits(pair, maxAgeMs, maxSpreadBps);
  if (notAfterMs !== undefined && (!Number.isSafeInteger(notAfterMs) || notAfterMs <= 0)) {
    throw new Error(`Invalid ${pair} observation cutoff.`);
  }
  if (!Number.isSafeInteger(minRemainingMs) || minRemainingMs < 0 ||
      (previousObservationMs !== undefined && (typeof previousObservationMs !== "bigint" || previousObservationMs < 0n))) {
    throw new Error(`Invalid ${pair} publication bounds.`);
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
      const detail = `${venues[index]} ${pair} trade is in the future.`;
      if (!direct) throw new Error(detail);
      excluded.push(detail);
      continue;
    }
    if ("unavailable" in result) {
      if (!direct && result.invalid) throw new Error(result.unavailable);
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
  const report = reportFromTrades(market, observations, maxAgeMs, maxSpreadBps);
  if (direct && observations.length > 2) {
    const advances = (candidate: FxReport) =>
      previousObservationMs === undefined || candidate.observedAtMs > previousObservationMs;
    if (!advances(report) || report.expiresAtMs - nowMs < BigInt(minRemainingMs)) {
      const newest = [...observations].sort((a, b) => Number(b.observedAtMs - a.observedAtMs)).slice(0, 2);
      const candidate = reportFromTrades(market, newest, maxAgeMs, maxSpreadBps);
      if (advances(candidate) && candidate.expiresAtMs > report.expiresAtMs) return { observations: newest, report: candidate };
    }
  }
  return { observations, report };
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

export function reportFromMajorUsdTrades(
  pair: MajorUsdPair, observations: readonly MajorUsdTradeObservation[], maxAgeMs = DEFAULT_ADA_MAX_AGE_MS, maxSpreadBps = MAX_SPREAD_BPS,
): FxReport {
  return reportFromTrades(getMajorMarket(pair), observations, maxAgeMs, maxSpreadBps);
}

export function readLiveMajorUsdQuote(pair: MajorUsdPair, options: LiveAdaQuoteOptions = {}): Promise<LiveMajorUsdQuote> {
  return readLiveQuote(getMajorMarket(pair), options);
}
