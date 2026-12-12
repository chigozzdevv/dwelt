import { createServer, type ServerResponse } from "node:http";
import type { NativeChartSnapshot } from "./native-chart.js";
import type { PoolPriceReading } from "./oracle.js";
import { checkExpiry, decimalPrice, identity, type Feed, type History, type Price } from "./sdk/feeds.js";

export type FeedSource = {
  feed: Feed;
  read(): Promise<PoolPriceReading>;
  history(): NativeChartSnapshot;
  close(): void;
};

export function priceSnapshot(feed: Feed, reading: PoolPriceReading): Price {
  const observedAtMs = Number(reading.lastObservationMs);
  const asOfMs = Number(reading.asOfMs);
  const sources = reading.sources?.map(({ protocol, status, changedAfter, lovelace }) =>
    ({ protocol, status, changedAfterMs: Number(changedAfter) || null, depth: lovelace.toString() }));
  const base = { ...identity(feed), observedAtMs, asOfMs, output: reading.feedOutRef, ...(sources && { sources }),
    expiresAtMs: observedAtMs + feed.maxStalenessMs };
  if (!Number.isSafeInteger(observedAtMs) || !Number.isSafeInteger(asOfMs) ||
      observedAtMs > asOfMs || asOfMs > Date.now() + 30_000) throw new Error("Invalid chain time");
  if (reading.status !== "live") {
    return { ...base, status: reading.status, price: null, twap: null, effectiveWindowMs: null };
  }
  const effectiveWindowMs = Number(reading.effectiveWindowMs);
  if (!reading.twap || effectiveWindowMs < feed.windowMs || effectiveWindowMs > 2 * feed.windowMs ||
      !Number.isSafeInteger(effectiveWindowMs) || reading.observations < feed.warmup) {
    throw new Error("Incomplete Dwelt reading");
  }
  const twap = reading.twap.toString();
  return checkExpiry({ ...base, status: "live", price: decimalPrice(feed, twap), twap, effectiveWindowMs });
}

function historySnapshot(feed: Feed, snapshot: NativeChartSnapshot, limit: number): History {
  if (snapshot.network !== feed.network || snapshot.policyId !== feed.policyId || snapshot.feedName !== feed.tokenName ||
      snapshot.scale !== feed.scale) throw new Error("Incorrect Dwelt archive");
  return {
    ...identity(feed), status: snapshot.status, fetchedAtMs: snapshot.fetchedAtMs ? Number(snapshot.fetchedAtMs) : null,
    points: snapshot.points.slice(-limit).map(point => {
      const { output, twapAtConfirmation: twap, continuityReset, freshnessGapBefore: gap } = point;
      return {
        output, twap, reservesChanged: point.reservesChanged, price: twap === null ? null : decimalPrice(feed, twap),
        observedAtMs: Number(point.observedAtMs), confirmedAtMs: Number(point.confirmedAtMs),
        effectiveWindowMs: point.effectiveWindowMs ? Number(point.effectiveWindowMs) : null,
        continuityReset, freshnessGapBefore: gap && { fromMs: Number(gap.fromMs), toMs: Number(gap.toMs) },
      };
    }),
  };
}

function json(res: ServerResponse, code: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function channel(source: FeedSource, pollMs: number) {
  const clients = new Set<ServerResponse>();
  let price: Price | undefined;
  let stopped = false;
  let expiry: NodeJS.Timeout;
  let next: NodeJS.Timeout;

  function send(client: ServerResponse, frame: string) {
    if (!client.write(frame)) client.destroy();
  }

  function update(value: Price) {
    const changed = price?.output !== value.output || price.status !== value.status || price.twap !== value.twap;
    price = value;
    if (changed) {
      const frame = "data: " + JSON.stringify(value) + "\n\n";
      for (const client of clients) send(client, frame);
    }
  }

  async function refresh() {
    try {
      const value = priceSnapshot(source.feed, await source.read());
      if (stopped) return;
      clearTimeout(expiry);
      update(value);
      if (value.status === "live") {
        expiry = setTimeout(() => update(checkExpiry(value, value.expiresAtMs)), value.expiresAtMs - Date.now());
      }
    } catch {
      clearTimeout(expiry);
      price = undefined;
      for (const client of clients) client.end();
    } finally {
      const nearExpiry = price && (price.status === "live" || price.status === "stale") &&
        Math.abs(price.expiresAtMs - Date.now()) <= 60_000;
      if (!stopped) next = setTimeout(refresh, nearExpiry ? Math.min(pollMs, 3_000) : pollMs);
    }
  }

  const keepalive = setInterval(() => {
    for (const client of clients) send(client, ": keepalive\n\n");
  }, 12_000);
  void refresh();

  return {
    source,
    ready: () => Boolean(price),
    serve(res: ServerResponse, stream: boolean) {
      if (!price) return json(res, 503, { error: "Feed unavailable" });
      const current = checkExpiry(price);
      if (!stream) return json(res, 200, current);
      if (clients.size >= 500) return json(res, 503, { error: "Subscription limit reached" });
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      clients.add(res);
      res.once("close", () => clients.delete(res));
      send(res, "data: " + JSON.stringify(current) + "\n\n");
    },
    close() {
      stopped = true;
      clearTimeout(next);
      clearTimeout(expiry);
      clearInterval(keepalive);
      for (const client of clients) client.end();
      source.close();
    },
  };
}

export function feedApi(sources: FeedSource[], pollMs = 15_000) {
  const version = (feed: Feed) => "version" in feed ? feed.version : "v1";
  const channels = new Map(sources.map(source => [
    "/" + version(source.feed) + "/feeds/" + source.feed.pair.replace("/", "-"), channel(source, pollMs),
  ]));
  const server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return json(res, 405, { error: "Expected GET" });
    }
    try {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
      if (pathname === "/health") {
        const ready = [...channels.values()].every(c => c.ready());
        return json(res, ready ? 200 : 503, { ready });
      }
      if (pathname === "/v1/feeds" || pathname === "/v2/feeds") {
        return json(res, 200, sources.map(source => source.feed).filter(feed => pathname === "/" + version(feed) + "/feeds"));
      }
      const match = /^(\/v[12]\/feeds\/[^/]+)(?:\/(stream|history))?$/.exec(pathname);
      const entry = match && channels.get(match[1]);
      if (!match || !entry) return json(res, 404, { error: "Unknown Dwelt endpoint or pair" });
      if (match[2] === "history") {
        const limit = searchParams.get("limit") ?? "100";
        if (!/^[1-9]\d{0,3}$/.test(limit) || Number(limit) > 1440 || searchParams.getAll("limit").length > 1) {
          return json(res, 400, { error: "Expected a limit between 1 and 1440" });
        }
        return json(res, 200, historySnapshot(entry.source.feed, entry.source.history(), Number(limit)));
      }
      entry.serve(res, match[2] === "stream");
    } catch {
      if (!res.headersSent) json(res, 503, { error: "Feed unavailable" });
      else res.destroy();
    }
  });
  server.maxConnections = 1100;
  return {
    server,
    close() {
      for (const entry of channels.values()) entry.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
