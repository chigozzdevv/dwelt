import { MAINNET_FEEDS, pairId } from "../src/feed-catalog.js";

function resource(url: string) {
  let initial: { started: number; response: Promise<Response | null> } | undefined;
  const fetchNow = (signal: AbortSignal) => fetch(url, { signal, cache: "no-store" });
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
      return fetchNow(signal);
    },
  };
}

function nativeFeed(id: string) {
  const query = id ? "?pair=" + encodeURIComponent(id) : "";
  return {
    config: resource("/api/demo/lending-config" + query),
    price: resource("/api/feeds" + query),
    history: resource("/api/demo/native-history" + query),
    snapshotKey: "dwelt:public-price" + query,
  };
}

export const nativeRequests = { "": nativeFeed(""), "tusdm-ada": nativeFeed("tusdm-ada") };
export type NativePair = keyof typeof nativeRequests;

export function selectedFeed(search: string) {
  const pairs = new URLSearchParams(search).getAll("pair");
  if (!pairs.length) return { native: "" } as const;
  if (pairs.length !== 1) return;
  const id = pairs[0].toLowerCase();
  if (id === "tusdm-ada") return { native: id } as const;
  const pool = MAINNET_FEEDS.find(feed => pairId(feed) === id);
  if (pool) return { pool };
}

const poolRequests = new Map<string, ReturnType<typeof resource>>();

export function poolPrice(id: string) {
  const existing = poolRequests.get(id);
  if (existing) return existing;
  const request = resource("/api/feeds/mainnet/" + encodeURIComponent(id));
  poolRequests.set(id, request);
  return request;
}
