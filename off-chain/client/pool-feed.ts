import { useCallback, useMemo, useRef } from "react";
import { MAINNET_FEEDS, pairId, POOL_WINDOW_MS, type MainnetFeed } from "../src/feed-catalog.js";
import type { PoolDetail } from "../src/pool-service.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { poolPrice } from "./feed-requests";
import { useClock, useRead } from "./native-feed";

const saved = new Map<string, PoolDetail>();
const integerFields = new Set(["spot", "depth", "twap", "poolTwap", "priceScale", "fivePercent", "tenPercent"]);
const positive = (n: unknown): n is bigint => typeof n === "bigint" && n > 0n;
const validOutput = (value: string) => /^[0-9a-f]{64}#\d+$/.test(value);

function matchesSample(point: PoolDetail["history"]["points"][number], sample: PoolDetail["sample"]) {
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
        !positive(point.spot) || (point.twap !== null && !positive(point.twap)) || !validOutput(point.output) ||
        !Number.isSafeInteger(point.timeMs) || point.timeMs > sample.poolTimeMs ||
        point.timeMs <= (history.points[i - 1]?.timeMs ?? 0))) {
    throw new Error("Invalid pool data.");
  }
  const last = history.points.at(-1);
  if ((history.status === "ready" || data.poolTwap !== null) &&
    (!last || !matchesSample(last, sample) || last.twap !== data.poolTwap)) throw new Error("Pool history does not match the latest output.");
  return data;
}

let nextPreload = 0;
const storageKey = (id: string) => "dwelt:mainnet-pool:" + id;

function withCachedChart(data: PoolDetail, previous?: PoolDetail): PoolDetail {
  if (data.history.points.length || !data.sample || previous?.id !== data.id) return data;
  const last = previous.history.points.at(-1);
  if (!last || !matchesSample(last, data.sample)) return data;
  return { ...data, history: { ...data.history, points: previous.history.points } };
}

export async function prefetchPools() {
  if (Date.now() < nextPreload) return;
  nextPreload = Date.now() + 30_000;
  try {
    const response = await fetch("/api/feeds/mainnet", { cache: "no-store", priority: "low", signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return;
    const rows = await response.json();
    if (!Array.isArray(rows)) return;
    for (const feed of MAINNET_FEEDS) {
      const id = pairId(feed);
      const row = rows.find(item => item?.id === id);
      const previous = saved.get(id);
      if (!row?.sample || row.checkedAtMs <= (previous?.checkedAtMs ?? 0)) continue;
      try {
        const quote = parsePool(JSON.stringify({ ...row, windowMs: POOL_WINDOW_MS, poolTwap: null,
          history: { status: "loading", points: [] } }), feed);
        saved.set(id, withCachedChart(quote, previous));
      } catch { continue; }
    }
  } catch { nextPreload = Date.now() + 10_000; }
}

export function cachedPool(feed: MainnetFeed, now = Date.now()) {
  const id = pairId(feed);
  const snapshot = saved.get(id);
  const previous = snapshot && snapshot.checkedAtMs <= now && now - snapshot.checkedAtMs < 600_000 ? snapshot : undefined;
  try {
    const text = sessionStorage.getItem(storageKey(id));
    if (text) {
      const detail = parsePool(text, feed);
      if (detail.checkedAtMs <= now && now - detail.checkedAtMs < 600_000) {
        if (!previous || detail.checkedAtMs >= previous.checkedAtMs) return detail;
        return withCachedChart(previous, detail);
      }
    }
  } catch {}
  return previous;
}

const pollInterval = (data: PoolDetail) => data.history.status === "loading" ? 100 :
  data.status === "delayed" || data.history.status === "unavailable" ? 10_000 :
  Math.max(2_000, Math.min(30_000, data.checkedAtMs + 30_000 - Date.now()));

export function usePool(feed: MainnetFeed) {
  const id = pairId(feed);
  const cached = useMemo(() => cachedPool(feed), [feed]);
  const waiting = useRef(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const response = await poolPrice(id, waiting.current).read(signal);
    if (!response.ok) throw new Error("Pool unavailable.");
    const text = await response.text();
    const previous = saved.get(id);
    const data = withCachedChart(parsePool(text, feed), previous?.history.points.length ? previous : cached);
    signal.throwIfAborted();
    waiting.current = data.history.status === "loading";
    saved.set(id, data);
    if (data.history.status === "ready") {
      try { sessionStorage.setItem(storageKey(id), text); } catch {}
    }
    return data;
  }, [feed, id, cached]);
  const { value, failed, retry } = useRead(load, pollInterval);
  const now = useClock();
  const previous = value ?? cached;
  const data = previous && previous.id === id && now - previous.checkedAtMs < 600_000 ? previous : undefined;
  const sample = data?.sample;
  const status = !sample ? (failed || previous ? "Unavailable" : "Loading")
    : failed || data.status === "delayed" || now - sample.tipTimeMs > 180_000 || sample.tipTimeMs > now
    ? "Update delayed" : !value ? "Checking" : now - sample.poolTimeMs >= POOL_WINDOW_MS ? "Inactive" : "Recent";
  return { data, sample, status, now, failed, retry };
}
