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
        if (response?.ok) return response;
      }
      return fetchNow(signal);
    },
  };
}

export const marketConfig = resource("/api/demo/lending-config");
export const feedPrice = resource("/api/feeds");
export const feedHistory = resource("/api/demo/native-history");
const poolRequests = new Map<string, ReturnType<typeof resource>>();

export function poolPrice(id: string) {
  const existing = poolRequests.get(id);
  if (existing) return existing;
  const request = resource("/api/feeds/mainnet/" + encodeURIComponent(id));
  poolRequests.set(id, request);
  return request;
}
