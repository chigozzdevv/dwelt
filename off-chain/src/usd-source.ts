import type { FxReport } from "./fx.js";

export const DEFAULT_USD_MAX_AGE_MS = 15 * 60 * 1_000;
const MAX_SPREAD_BPS = 50;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_TIMESTAMP = BigInt(Number.MAX_SAFE_INTEGER);
const TRADE_URLS = {
  gemini: "https://api.gemini.com/v1/trades/usdcusd?limit_trades=5",
  bitstamp: "https://www.bitstamp.net/api/v2/transactions/usdcusd/?time=hour",
  kraken: "https://api.kraken.com/0/public/Trades?pair=USDCUSD&count=10",
};
type Venue = keyof typeof TRADE_URLS;
const VENUES = Object.keys(TRADE_URLS) as Venue[];

export type UsdTradeObservation = {
  venue: Venue;
  pair: "USDC/USD";
  tradeId: string;
  observedAtMs: bigint;
  usdMicros: bigint;
};

export type LiveUsdQuote = {
  report: FxReport;
  observations: readonly UsdTradeObservation[];
};

export type LiveUsdQuoteOptions = {
  maxAgeMs?: number;
  maxSpreadBps?: number;
  fetch?: typeof fetch;
  now?: () => number;
};

type VenueRead = { trade: UsdTradeObservation } | { unavailable: string };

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

function decodeTrade(venue: Venue, value: unknown): UsdTradeObservation | undefined {
  if (venue === "kraken") {
    if (!Array.isArray(value) || typeof value[2] !== "number") throw new Error("Invalid Kraken trade.");
    const [price, , seconds, , , , id] = value;
    return {
      venue, pair: "USDC/USD", tradeId: tradeId(id), observedAtMs: tradeTime(Math.floor(seconds * 1_000)),
      usdMicros: usdMicros(price),
    };
  }
  const row = tradeObject(value);
  if (row.broken === true) return;
  if (venue === "gemini" && row.exchange !== "gemini") throw new Error("Unexpected exchange.");
  const timestamp = venue === "gemini" ? row.timestampms :
    typeof row.date === "string" && /^\d{1,13}$/.test(row.date) ? Number(row.date) * 1_000 : NaN;
  return {
    venue, pair: "USDC/USD", tradeId: tradeId(row.tid), observedAtMs: tradeTime(timestamp), usdMicros: usdMicros(row.price),
  };
}

async function latestTrade(venue: Venue, request: typeof fetch): Promise<VenueRead> {
  const unavailable = (detail: string) => ({ unavailable: `${venue} USDC/USD unavailable: ${detail}` });
  const url = TRADE_URLS[venue];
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
      rows = tradeObject(envelope.result).USDCUSD;
    }
    if (!Array.isArray(rows)) throw new Error("Expected a trade list.");
    let latest: UsdTradeObservation | undefined;
    for (const value of rows) {
      const trade = decodeTrade(venue, value);
      if (!trade) continue;
      if (!latest || trade.observedAtMs > latest.observedAtMs ||
          (trade.observedAtMs === latest.observedAtMs && BigInt(trade.tradeId) > BigInt(latest.tradeId))) {
        latest = trade;
      }
    }
    return latest ? { trade: latest } : unavailable("No usable trades.");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${venue} USDC/USD market data: ${detail}`, { cause: error });
  }
}

function checkQuoteLimits(maxAgeMs: number, maxSpreadBps: number) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isSafeInteger(maxSpreadBps) || maxSpreadBps < 0 || maxSpreadBps > 10_000) {
    throw new Error("Invalid USDC/USD quote age or spread limit.");
  }
}

export function reportFromUsdTrades(
  observations: readonly UsdTradeObservation[],
  maxAgeMs = DEFAULT_USD_MAX_AGE_MS,
  maxSpreadBps = MAX_SPREAD_BPS,
): FxReport {
  checkQuoteLimits(maxAgeMs, maxSpreadBps);
  const venues = new Set(observations.map(trade => trade.venue));
  if (venues.size < 2 || venues.size !== observations.length || [...venues].some(venue => !VENUES.includes(venue))) {
    throw new Error("Expected one USDC/USD trade per venue from at least two of Gemini, Bitstamp and Kraken.");
  }
  for (const trade of observations) {
    tradeId(trade.tradeId);
    if (trade.pair !== "USDC/USD" || typeof trade.usdMicros !== "bigint" || trade.usdMicros <= 0n ||
        typeof trade.observedAtMs !== "bigint" || trade.observedAtMs <= 0n || trade.observedAtMs > MAX_TIMESTAMP) {
      throw new Error(`Invalid ${trade.venue} USDC/USD trade evidence.`);
    }
  }
  const prices = observations.map(trade => trade.usdMicros).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const low = prices[0];
  const high = prices[prices.length - 1];
  if ((high - low) * 10_000n > low * BigInt(maxSpreadBps)) {
    throw new Error("USDC/USD venue trades diverge.");
  }
  const observedAtMs = observations.reduce((oldest, trade) =>
    trade.observedAtMs < oldest ? trade.observedAtMs : oldest, observations[0].observedAtMs);
  const expiresAtMs = observedAtMs + BigInt(maxAgeMs);
  if (expiresAtMs > MAX_TIMESTAMP) throw new Error("Invalid USDC/USD quote expiration.");
  const stableUsdMicros = prices.length === 2 ? (low + high + 1n) / 2n : prices[1];
  return { stableUsdMicros, observedAtMs, expiresAtMs };
}

/**
 * Live fiat quotes for USDC, the token held in xReserve against Cardano USDCx.
 * Use at least two venues' latest trades, with expiry measured from the oldest.
 */
export async function readLiveUsdQuote(options: LiveUsdQuoteOptions = {}): Promise<LiveUsdQuote> {
  const { maxAgeMs = DEFAULT_USD_MAX_AGE_MS, maxSpreadBps = MAX_SPREAD_BPS, fetch: request = fetch, now = Date.now } = options;
  checkQuoteLimits(maxAgeMs, maxSpreadBps);
  const results = await Promise.all(VENUES.map(venue => latestTrade(venue, request)));
  const checkedAt = now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0) throw new Error("Invalid USDC/USD quote clock.");
  const nowMs = BigInt(checkedAt);
  const observations: UsdTradeObservation[] = [];
  const excluded: string[] = [];
  for (const result of results) {
    if ("unavailable" in result) {
      excluded.push(result.unavailable);
      continue;
    }
    const { trade } = result;
    if (trade.observedAtMs > nowMs) throw new Error(`${trade.venue} USDC/USD trade is in the future.`);
    if (nowMs - trade.observedAtMs >= BigInt(maxAgeMs)) {
      excluded.push(`${trade.venue} USDC/USD trade is stale.`);
      continue;
    }
    observations.push(trade);
  }
  if (observations.length < 2) {
    throw new Error(`Need fresh USDC/USD trades from at least two venues. ${excluded.join(" ")}`);
  }
  return { observations, report: reportFromUsdTrades(observations, maxAgeMs, maxSpreadBps) };
}
