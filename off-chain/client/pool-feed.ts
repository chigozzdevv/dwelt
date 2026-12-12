import { useCallback } from "react";
import { MAINNET_FEEDS, pairId, POOL_WINDOW_MS, type MainnetFeed } from "../src/feed-catalog.js";
import type { PoolDetail } from "../src/pool-service.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { poolPrice } from "./feed-requests";
import { useClock, useRead } from "./native-feed";

const saved = new Map<string, PoolDetail>();
const integerFields = new Set(["spot", "depth", "twap", "poolTwap", "priceScale", "fivePercent", "tenPercent"]);
const positive = (n: unknown): n is bigint => typeof n === "bigint" && n > 0n;
const validOutput = (value: string) => /^[0-9a-f]{64}#\d+$/.test(value);

export function selectedPool(search: string) {
  const value = new URLSearchParams(search).get("pair");
  return MAINNET_FEEDS.find(feed => pairId(feed) === value?.toLowerCase());
}

export function parsePool(text: string, feed: MainnetFeed): PoolDetail {
  const data: PoolDetail = JSON.parse(text, (key, value) => integerFields.has(key) &&
    typeof value === "string" && /^\d{1,78}$/.test(value) ? BigInt(value) : value);
  const { sample, source, history } = data;
  const pinned = feed.source;
  if (data.kind !== "mainnet-pool" || data.network !== "mainnet" || data.id !== pairId(feed) ||
      data.baseSymbol !== feed.baseSymbol || data.baseDecimals !== feed.baseDecimals ||
      data.quoteSymbol !== "ADA" || data.quoteDecimals !== 6 || data.priceScale !== PRICE_SCALE ||
      data.windowMs !== POOL_WINDOW_MS || data.poolAddress !== feed.poolAddress ||
      source?.base?.policyId !== pinned.base.policyId || source.base.tokenName !== pinned.base.tokenName ||
      source.quote?.policyId !== "" || source.quote.tokenName !== "" || source.lpName !== pinned.lpName ||
      source.poolScriptHash !== pinned.poolScriptHash || source.authName !== pinned.authName || source.authPolicy !== pinned.authPolicy ||
      !sample || !positive(sample.spot) || !positive(sample.depth) || !validOutput(sample.poolOutRef) ||
      !Number.isSafeInteger(sample.poolTimeMs) || sample.poolTimeMs <= 0 || !Number.isSafeInteger(sample.tipTimeMs) ||
      sample.poolTimeMs > sample.tipTimeMs || !Number.isSafeInteger(data.checkedAtMs) || data.checkedAtMs < sample.tipTimeMs ||
      !["recent", "inactive", "delayed"].includes(data.status) || !["ready", "loading", "unavailable"].includes(history?.status) ||
      !Array.isArray(history.points) || history.points.some((point, i) =>
        !positive(point.spot) || (point.twap !== null && !positive(point.twap)) || !validOutput(point.output) ||
        !Number.isSafeInteger(point.timeMs) || point.timeMs > sample.poolTimeMs ||
        point.timeMs <= (history.points[i - 1]?.timeMs ?? 0))) {
    throw new Error("Invalid pool data.");
  }
  const last = history.points.at(-1);
  if ((history.status === "ready" || data.poolTwap !== null) &&
    (!last || last.output !== sample.poolOutRef || last.timeMs !== sample.poolTimeMs || last.spot !== sample.spot ||
     last.depth !== sample.depth || last.twap !== data.poolTwap)) throw new Error("Pool history does not match the latest output.");
  return data;
}

const pollInterval = (data: PoolDetail) => data.history.status === "loading" ? 2_500 :
  data.status === "delayed" || data.history.status === "unavailable" ? 10_000 : 30_000;

export function usePool(feed: MainnetFeed) {
  const id = pairId(feed);
  const load = useCallback(async (signal: AbortSignal) => {
    const response = await poolPrice(id).read(signal);
    if (!response.ok) throw new Error("Pool unavailable.");
    const data = parsePool(await response.text(), feed);
    signal.throwIfAborted();
    saved.set(id, data);
    return data;
  }, [feed, id]);
  const { value, failed, retry } = useRead(load, pollInterval);
  const now = useClock();
  const previous = value ?? saved.get(id);
  const data = previous && previous.id === id && now - previous.checkedAtMs < 600_000 ? previous : undefined;
  const sample = data?.sample;
  const status = !sample ? (failed || previous ? "Unavailable" : "Loading")
    : failed || !value || data.status === "delayed" || now - sample.tipTimeMs > 180_000 || sample.tipTimeMs > now
    ? "Update delayed" : now - sample.poolTimeMs >= POOL_WINDOW_MS ? "Inactive" : "Recent";
  return { data, sample, status, now, failed, retry };
}
