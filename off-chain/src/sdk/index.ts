import { compositeFeeds, checkExpiry, decimalPrice, feeds, type Feed, type History, type Pair, type Price } from "./feeds.js";

export { type Source } from "./feeds.js";
export { feeds, compositeFeeds, checkExpiry, type Feed, type History, type Pair, type Price };

export type Options = { network: "preprod"; version?: "v1" | "v2"; baseUrl?: string };
export type SubscriptionOptions = { signal?: AbortSignal; onError?: (error: Error) => void };

function checkFeed(feed: Feed, value: Price | History) {
  if (value?.network !== feed.network || value.pair !== feed.pair ||
      value.policyId !== feed.policyId || value.tokenName !== feed.tokenName) {
    throw new Error("Dwelt feed identity mismatch");
  }
}

function validPoint(feed: Feed, point: History["points"][number] | Price) {
  const { twap, price, effectiveWindowMs, output, observedAtMs } = point;
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs <= 0 || !/^[a-f0-9]{64}#\d+$/.test(output)) return false;
  if (twap === null) return price === null && effectiveWindowMs === null;
  return typeof twap === "string" && price === decimalPrice(feed, twap) &&
    effectiveWindowMs !== null && Number.isSafeInteger(effectiveWindowMs) &&
    effectiveWindowMs >= feed.windowMs && effectiveWindowMs <= 2 * feed.windowMs;
}

function checkedPrice(feed: Feed, value: Price): Price {
  checkFeed(feed, value);
  if (value.sources !== undefined && (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > 3 ||
      !value.sources.every(s => ["minswap-v2", "sundae-v3", "wingriders-rapid"].includes(s?.protocol) &&
        ["included", "outlier", "thin", "inactive", "unpriced", "eligible", "disagreement"].includes(s.status) &&
        typeof s.depth === "string" && /^[1-9]\d{0,77}$/.test(s.depth) &&
        (s.changedAfterMs === null || (Number.isSafeInteger(s.changedAfterMs) && s.changedAfterMs > 0 &&
          s.changedAfterMs < value.observedAtMs))))) throw new Error("Invalid Dwelt sources");
  if (!validPoint(feed, value) || !Number.isSafeInteger(value.asOfMs) ||
      value.expiresAtMs !== value.observedAtMs + feed.maxStalenessMs ||
      !["live", "warming", "paused", "stale", "thin", "suspended"].includes(value.status) ||
      (value.status === "live") !== (value.twap !== null) ||
      value.observedAtMs > value.asOfMs || value.asOfMs > Date.now() + 30_000) {
    throw new Error("Invalid Dwelt reading");
  }
  return checkExpiry(value);
}

function checkResponse(response: Response, type: string) {
  if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== type) {
    void response.body?.cancel();
    throw new Error("Dwelt request failed (" + response.status + ")");
  }
}

async function stream(url: string, signal: AbortSignal, publish: (price: Price) => void) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  let watchdog = setTimeout(cancel, 30_000);
  try {
    const response = await fetch(url, { headers: { Accept: "text/event-stream" }, signal: controller.signal });
    checkResponse(response, "text/event-stream");
    if (!response.body) throw new Error("Missing Dwelt stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Dwelt stream closed");
      clearTimeout(watchdog);
      watchdog = setTimeout(cancel, 30_000);
      buffer += decoder.decode(value, { stream: true });
      let next;
      while ((next = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, next.index);
        buffer = buffer.slice(next.index + next[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
        if (data && !signal.aborted) publish(JSON.parse(data));
      }
      if (buffer.length > 16_384) throw new Error("Invalid Dwelt stream frame");
    }
  } finally {
    clearTimeout(watchdog);
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export class Dwelt {
  private readonly root: string;

  private readonly registry: Readonly<Partial<Record<Pair, Feed>>>;

  private feedFor(pair: Pair) {
    const feed = Object.hasOwn(this.registry, pair) && this.registry[pair];
    if (!feed) throw new RangeError("Unknown Dwelt pair");
    return feed;
  }

  constructor({ network, version = "v1", baseUrl = "https://dwelt.trydepth.xyz" }: Options) {
    if (network !== "preprod") throw new RangeError("Only Cardano Preprod is supported");
    const url = new URL(baseUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new TypeError("Expected a Dwelt API base URL");
    }
    if (version !== "v1" && version !== "v2") throw new RangeError("Unknown feed version");
    this.registry = version === "v2" ? compositeFeeds : feeds;
    this.root = url.href.replace(/\/+$/, "") + "/" + version + "/feeds/";
  }

  private url(pair: Pair) {
    return this.root + this.feedFor(pair).pair.replace("/", "-");
  }

  private async json(path: string) {
    const response = await fetch(path, { signal: AbortSignal.timeout(12_000) });
    checkResponse(response, "application/json");
    return response.json();
  }

  async getPrice(pair: Pair): Promise<Price> {
    return checkedPrice(this.feedFor(pair), await this.json(this.url(pair)) as Price);
  }

  async getHistory(pair: Pair, limit = 100): Promise<History> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1440) throw new RangeError("Expected 1 to 1440 points");
    const feed = this.feedFor(pair);
    const value = await this.json(this.url(pair) + "/history?limit=" + limit) as History;
    checkFeed(feed, value);
    if (!Array.isArray(value.points) || value.points.length > limit ||
        !["loading", "empty", "live", "stale", "unavailable"].includes(value.status) ||
        !(value.fetchedAtMs === null || Number.isSafeInteger(value.fetchedAtMs)) ||
        !value.points.every((p, i, points) => validPoint(feed, p) && typeof p.continuityReset === "boolean" &&
          (p.reservesChanged === undefined || typeof p.reservesChanged === "boolean") &&
          (p.freshnessGapBefore === null || (Number.isSafeInteger(p.freshnessGapBefore?.fromMs) &&
            p.freshnessGapBefore.toMs === p.confirmedAtMs && p.freshnessGapBefore.fromMs < p.freshnessGapBefore.toMs)) &&
          Number.isSafeInteger(p.confirmedAtMs) && p.confirmedAtMs >= p.observedAtMs &&
          (i === 0 || p.confirmedAtMs > points[i - 1].confirmedAtMs))) throw new Error("Invalid Dwelt history");
    return value;
  }

  subscribe(pair: Pair, onPrice: (value: Price) => void, options: SubscriptionOptions = {}): () => void {
    const feed = this.feedFor(pair);
    const url = this.url(pair) + "/stream";
    const controller = new AbortController();
    let expiry: ReturnType<typeof setTimeout>;
    let retry: ReturnType<typeof setTimeout>;
    let delay = 1000;
    let expiredOutput: string | undefined;
    const publish = (value: Price) => {
      if (value.status === "stale" && expiredOutput === value.output) return;
      expiredOutput = value.status === "stale" ? value.output : undefined;
      onPrice(value);
    };
    const stop = () => {
      controller.abort();
      clearTimeout(expiry);
      clearTimeout(retry);
      options.signal?.removeEventListener("abort", stop);
    };
    const connect = async () => {
      try {
        await stream(url, controller.signal, data => {
          const value = checkedPrice(feed, data);
          delay = 1000;
          clearTimeout(expiry);
          if (value.status === "live") {
            const stale = checkExpiry(value, value.expiresAtMs);
            expiry = setTimeout(() => publish(stale), value.expiresAtMs - Date.now());
          }
          publish(value);
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        retry = setTimeout(connect, delay + Math.random() * 250);
        delay = Math.min(delay * 2, 30_000);
        options.onError?.(error instanceof Error ? error : new Error("Dwelt stream failed"));
      }
    };
    if (!options.signal?.aborted) {
      options.signal?.addEventListener("abort", stop, { once: true });
      void connect();
    }
    return stop;
  }
}
