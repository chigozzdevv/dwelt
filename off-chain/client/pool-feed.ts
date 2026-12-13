import { useCallback, useMemo, useRef } from "react";
import { MAINNET_FEEDS, pairId, POOL_WINDOW_MS, type MainnetFeed } from "../src/feed-catalog.js";
import type { PoolDetail } from "../src/pool-service.js";
import { matchesSample, parsePool } from "../src/pool-data.js";
import { apiUrl, poolPrice } from "./feed-requests";
import { useClock, useRead } from "./native-feed";

const saved = new Map<string, PoolDetail>();

let nextPreload = 0;
const storageKey = (id: string) => "dwelt:mainnet-pool:" + id;

function withCachedChart(data: PoolDetail, previous?: PoolDetail): PoolDetail {
  if (data.history.points.length || !data.sample || previous?.id !== data.id) return data;
  const last = previous.history.points.at(-1);
  if (!last || !matchesSample(last, data.sample)) return data;
  return { ...data, history: { ...data.history, points: previous.history.points } };
}

function rememberPool(feed: MainnetFeed, text: string, cached?: PoolDetail) {
  const id = pairId(feed);
  const previous = saved.get(id);
  const data = withCachedChart(parsePool(text, feed), previous?.history.points.length ? previous : cached);
  saved.set(id, data);
  try {
    const key = storageKey(id);
    if (data.history.status === "ready" || !sessionStorage.getItem(key)) sessionStorage.setItem(key, text);
  } catch {}
  return data;
}

export async function prefetchPools() {
  if (Date.now() < nextPreload) return;
  nextPreload = Date.now() + 30_000;
  try {
    const response = await fetch(apiUrl("/api/feeds/mainnet?history=cached"), {
      cache: "no-store", priority: "low", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return;
    const rows = await response.json();
    if (!Array.isArray(rows)) return;
    for (const feed of MAINNET_FEEDS) {
      const id = pairId(feed);
      const row = rows.find(item => item?.id === id);
      const previous = saved.get(id);
      if (!row?.sample || row.checkedAtMs < (previous?.checkedAtMs ?? 0)) continue;
      if (previous?.history.status === "ready" && previous.checkedAtMs === row.checkedAtMs) continue;
      try {
        rememberPool(feed, JSON.stringify(row));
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
    signal.throwIfAborted();
    const data = rememberPool(feed, text, cached);
    waiting.current = data.history.status === "loading";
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
