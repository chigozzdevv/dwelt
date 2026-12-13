import { MAINNET_FEEDS, pairId, isNativePair, nativeSymbols, type NativePair } from "../src/feed-catalog.js";

const apiOrigin = import.meta.env.VITE_API_ORIGIN ? new URL(import.meta.env.VITE_API_ORIGIN).origin : "";

export function apiUrl(path: string) {
  return apiOrigin + path;
}

function resource(url: string) {
  let initial: { started: number; response: Promise<Response | null> } | undefined;
  const fetchNow = (signal: AbortSignal) => fetch(apiUrl(url), { signal, cache: "no-store" });
  return {
    preload() {
      initial ??= { started: Date.now(), response: fetchNow(AbortSignal.timeout(20_000)).catch(() => null) };
    },
    async read(signal: AbortSignal) {
      const request = initial;
      initial = undefined;
      if (request && Date.now() - request.started < 15_000) {
        const response = await request.response;
        signal.throwIfAborted();
        if (response) return response;
      }
      try {
        return await fetchNow(signal);
      } catch (error) {
        if (signal.aborted || !(error instanceof TypeError)) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
        signal.throwIfAborted();
        return fetchNow(signal);
      }
    },
  };
}

function nativeFeed(id: NativePair) {
  const query = id ? "?pair=" + encodeURIComponent(id) : "";
  return {
    symbol: nativeSymbols[id],
    config: resource("/api/demo/lending-config" + query),
    price: resource("/api/feeds" + query),
    collateral: resource("/api/demo/collateral" + query),
    pool: resource("/api/demo/lending-pool" + query),
    history: resource("/api/demo/native-history" + query),
    snapshotKey: "dwelt:public-price" + query,
  };
}

export { isNativePair, type NativePair };

export const nativeRequests = Object.fromEntries(
  (Object.keys(nativeSymbols) as NativePair[]).map(id => [id, nativeFeed(id)]),
) as Record<NativePair, ReturnType<typeof nativeFeed>>;

export function selectedFeed(search: string) {
  const pairs = new URLSearchParams(search).getAll("pair");
  if (!pairs.length) return { native: "" } as const;
  if (pairs.length !== 1) return;
  const id = pairs[0].toLowerCase();
  if (id && isNativePair(id)) return { native: id } as const;
  const pool = MAINNET_FEEDS.find(feed => pairId(feed) === id);
  if (pool) return { pool };
}

const poolRequests = new Map<string, ReturnType<typeof resource>>();

export function poolPrice(id: string, waitForHistory = false) {
  const url = "/api/feeds/mainnet/" + encodeURIComponent(id) + (waitForHistory ? "?wait=history" : "");
  const existing = poolRequests.get(url);
  if (existing) return existing;
  const request = resource(url);
  poolRequests.set(url, request);
  return request;
}
