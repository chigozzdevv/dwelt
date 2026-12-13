import { pairId, POOL_WINDOW_MS, type MainnetFeed } from "./feed-catalog.js";
import type { PoolSample } from "./mainnet-pools.js";
import type { PoolPoint } from "./pool-history.js";
import type { PoolDetail } from "./pool-service.js";
import { PRICE_SCALE } from "./price-scale.js";

const integerFields = new Set(["spot", "depth", "twap", "poolTwap", "priceScale", "fivePercent", "tenPercent"]);
const positive = (n: unknown): n is bigint => typeof n === "bigint" && n > 0n;
const validOutput = (value: string) => /^[0-9a-f]{64}#\d+$/.test(value);

export function matchesSample(point: PoolPoint, sample: PoolSample | null) {
  return !!sample && point.output === sample.poolOutRef && point.timeMs === sample.poolTimeMs &&
    point.spot === sample.spot && point.depth === sample.depth;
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
        !positive(point.spot) || !positive(point.depth) || (point.twap !== null && !positive(point.twap)) || !validOutput(point.output) ||
        !Number.isSafeInteger(point.timeMs) || point.timeMs > sample.poolTimeMs ||
        point.timeMs <= (history.points[i - 1]?.timeMs ?? 0))) {
    throw new Error("Invalid pool data.");
  }
  const last = history.points.at(-1);
  if ((history.status === "ready" || data.poolTwap !== null) &&
    (!last || !matchesSample(last, sample) || last.twap !== data.poolTwap)) throw new Error("Pool history does not match the latest output.");
  return data;
}
