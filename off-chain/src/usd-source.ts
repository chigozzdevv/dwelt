import type { FxReport } from "./fx.js";

export const DEFAULT_USD_MAX_AGE_MS = 15 * 60 * 1_000;
const MAX_SPREAD_BPS = 50;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_TIMESTAMP = BigInt(Number.MAX_SAFE_INTEGER);

export type UsdTradeObservation = {
  venue: "gemini" | "bitstamp";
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

type Venue = UsdTradeObservation["venue"];
type TradeRow = Record<string, unknown>;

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

function tradeTime(venue: Venue, row: TradeRow): bigint {
  let timestamp = row.timestampms;
  if (venue === "bitstamp") {
    const seconds = row.date;
    timestamp = typeof seconds === "string" && /^\d{1,13}$/.test(seconds) ? Number(seconds) * 1_000 : NaN;
  }
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error("Invalid trade timestamp.");
  }
  return BigInt(timestamp);
}

async function latestTrade(venue: Venue, url: string, request: typeof fetch): Promise<UsdTradeObservation> {
  try {
    const init: RequestInit = {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    const response = await request(url, init).catch((error: unknown) => {
      const cause = error instanceof TypeError ? error.cause : undefined;
      if (!(cause instanceof Error) || !("code" in cause) || (cause.code !== "EAI_AGAIN" && cause.code !== "ENOTFOUND")) {
        throw error;
      }
      return request(url, init);
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}.`);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error("Expected a trade list.");
    let latest: UsdTradeObservation | undefined;
    for (const value of rows) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a trade.");
      const row: TradeRow = value;
      if (row.broken === true) continue;
      if (venue === "gemini" && row.exchange !== "gemini") throw new Error("Unexpected exchange.");
      const trade: UsdTradeObservation = {
        venue, pair: "USDC/USD", tradeId: tradeId(row.tid), observedAtMs: tradeTime(venue, row),
        usdMicros: usdMicros(row.price),
      };
      if (!latest || trade.observedAtMs > latest.observedAtMs ||
          (trade.observedAtMs === latest.observedAtMs && BigInt(trade.tradeId) > BigInt(latest.tradeId))) {
        latest = trade;
      }
    }
    if (!latest) throw new Error("No usable trades.");
    return latest;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${venue} USDC/USD unavailable: ${detail}`, { cause: error });
  }
}

export function reportFromUsdTrades(
  observations: readonly UsdTradeObservation[],
  maxAgeMs = DEFAULT_USD_MAX_AGE_MS,
  maxSpreadBps = MAX_SPREAD_BPS,
): FxReport {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isSafeInteger(maxSpreadBps) || maxSpreadBps < 0 || maxSpreadBps > 10_000) {
    throw new Error("Invalid USDC/USD quote age or spread limit.");
  }
  const gemini = observations.find(trade => trade.venue === "gemini");
  const bitstamp = observations.find(trade => trade.venue === "bitstamp");
  if (observations.length !== 2 || !gemini || !bitstamp) {
    throw new Error("Expected one USDC/USD trade from Gemini and one from Bitstamp.");
  }
  for (const trade of observations) {
    tradeId(trade.tradeId);
    if (trade.pair !== "USDC/USD" || typeof trade.usdMicros !== "bigint" || trade.usdMicros <= 0n ||
        typeof trade.observedAtMs !== "bigint" || trade.observedAtMs <= 0n || trade.observedAtMs > MAX_TIMESTAMP) {
      throw new Error(`Invalid ${trade.venue} USDC/USD trade evidence.`);
    }
  }
  const [low, high] = gemini.usdMicros <= bitstamp.usdMicros
    ? [gemini.usdMicros, bitstamp.usdMicros] : [bitstamp.usdMicros, gemini.usdMicros];
  if ((high - low) * 10_000n > low * BigInt(maxSpreadBps)) {
    throw new Error("Gemini and Bitstamp USDC/USD trades diverge.");
  }
  const observedAtMs = gemini.observedAtMs < bitstamp.observedAtMs ? gemini.observedAtMs : bitstamp.observedAtMs;
  const expiresAtMs = observedAtMs + BigInt(maxAgeMs);
  if (expiresAtMs > MAX_TIMESTAMP) throw new Error("Invalid USDC/USD quote expiration.");
  return { stableUsdMicros: (low + high + 1n) / 2n, observedAtMs, expiresAtMs };
}

/**
 * Live fiat quotes for USDC, the token held in xReserve against Cardano USDCx.
 * Use both venues' latest trades, with an expiry measured from the older one.
 */
export async function readLiveUsdQuote(options: LiveUsdQuoteOptions = {}): Promise<LiveUsdQuote> {
  const { maxAgeMs = DEFAULT_USD_MAX_AGE_MS, maxSpreadBps, fetch: request = fetch, now = Date.now } = options;
  const observations = await Promise.all([
    latestTrade("gemini", "https://api.gemini.com/v1/trades/usdcusd?limit_trades=5", request),
    latestTrade("bitstamp", "https://www.bitstamp.net/api/v2/transactions/usdcusd/?time=hour", request),
  ] as const);
  const report = reportFromUsdTrades(observations, maxAgeMs, maxSpreadBps);
  const checkedAt = now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0) throw new Error("Invalid USDC/USD quote clock.");
  const nowMs = BigInt(checkedAt);
  for (const trade of observations) {
    if (trade.observedAtMs > nowMs) throw new Error(`${trade.venue} USDC/USD trade is in the future.`);
    if (nowMs - trade.observedAtMs >= BigInt(maxAgeMs)) {
      throw new Error(`${trade.venue} USDC/USD trade is stale.`);
    }
  }
  return { observations, report };
}
