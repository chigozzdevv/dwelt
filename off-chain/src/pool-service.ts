import { MAINNET_FEEDS, pairId, POOL_WINDOW_MS, type MainnetFeed } from "./feed-catalog.js";
import { shareFeedRead } from "./feed-failover.js";
import { MAX_TIP_AGE_MS, readMainnetPools, type PoolSample } from "./mainnet-pools.js";
import { readPoolHistory, type PoolPoint } from "./pool-history.js";
import { PRICE_SCALE } from "./price-scale.js";
import { costToMove } from "./pricing.js";

const refreshMs = 30_000;
const retryMs = 10_000;
const maxCacheMs = 10 * 60_000;

function reportFailure(name: string, error: unknown) {
  const reason = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code ?? error.message : "read failed";
  console.warn(`[Dwelt] ${name} · ${reason}`);
}

type History = {
  sample: PoolSample;
  points: readonly PoolPoint[];
  ready?: Promise<void>;
  retryAt?: number;
};

function matches(point: PoolPoint, sample: PoolSample) {
  return point.output === sample.poolOutRef && point.spot === sample.spot &&
    point.depth === sample.depth && point.timeMs === sample.poolTimeMs;
}

export function poolService(load = readMainnetPools, backfill = readPoolHistory, now = Date.now) {
  const history = new Map<string, History>();
  const active = new Set<Promise<void>>();
  let latest = new Map<string, PoolSample>();
  let checkedAtMs = 0;
  let nextRead = 0;
  let failed = false;

  const update = shareFeedRead(async () => {
    const started = now();
    try {
      latest = await load();
      checkedAtMs = now();
      nextRead = started + refreshMs;
      failed = false;
    } catch (error) {
      reportFailure("Mainnet pool prices", error);
      failed = true;
      nextRead = now() + retryMs;
    }
  });

  async function refresh(key?: string) {
    if (now() < nextRead) return;
    const pending = update();
    const cached = key ? latest.has(key) : latest.size > 0;
    if (!cached || now() - checkedAtMs >= maxCacheMs) await pending;
  }

  async function fill(entry: History, feed: MainnetFeed) {
    while (active.size >= 2) await Promise.race(active);
    const sample = latest.get(feed.baseSymbol);
    if (!sample) {
      history.delete(feed.baseSymbol);
      return;
    }
    entry.sample = sample;
    const task = backfill(feed, sample, entry.points).then(points => {
      const last = points.at(-1);
      if (!last || !matches(last, sample)) throw new Error("History does not match the current pool.");
      entry.points = points;
    }).catch(error => {
      reportFailure(feed.baseSymbol + "/ADA history", error);
      entry.retryAt = now() + retryMs;
    });
    active.add(task);
    await task;
    active.delete(task);
  }

  function archive(feed: MainnetFeed, sample: PoolSample) {
    const key = feed.baseSymbol;
    const previous = history.get(key);
    if (previous?.ready) return previous;
    if (previous && previous.sample.poolOutRef === sample.poolOutRef && previous.sample.poolTimeMs === sample.poolTimeMs &&
        previous.sample.depth === sample.depth && previous.sample.spot === sample.spot &&
        (!previous.retryAt || previous.retryAt > now())) return previous;

    const entry: History = { sample, points: previous?.points ?? [] };
    entry.ready = fill(entry, feed).finally(() => { entry.ready = undefined; });
    history.set(key, entry);
    return entry;
  }

  function snapshot(feed: MainnetFeed) {
    const age = now() - checkedAtMs;
    const sample = age >= 0 && age < maxCacheMs ? latest.get(feed.baseSymbol) : undefined;
    const status = !sample ? "unavailable" : failed || age >= refreshMs * 2 || now() - sample.tipTimeMs > MAX_TIP_AGE_MS ? "delayed"
      : now() - sample.poolTimeMs >= POOL_WINDOW_MS ? "inactive" : "recent";
    return {
      kind: "mainnet-pool", network: "mainnet", id: pairId(feed), ...feed, quoteSymbol: "ADA", quoteDecimals: 6,
      priceScale: PRICE_SCALE, checkedAtMs, status, sample: sample ?? null,
      costToMove: sample ? { fivePercent: costToMove(sample.depth, 500), tenPercent: costToMove(sample.depth, 1000) } : null,
    } as const;
  }

  return {
    async list() {
      await refresh();
      return MAINNET_FEEDS.map(snapshot);
    },
    async detail(feed: MainnetFeed, waitForHistory = false) {
      await refresh(feed.baseSymbol);
      let data = snapshot(feed);
      let entry = data.sample ? archive(feed, data.sample) : undefined;
      if (waitForHistory && entry?.ready) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([entry.ready, new Promise<void>(resolve => { timer = setTimeout(resolve, 8_000); })]);
        } finally {
          clearTimeout(timer);
        }
        data = snapshot(feed);
        entry = data.sample ? archive(feed, data.sample) : undefined;
      }
      const status = !entry || entry.retryAt ? "unavailable" : entry.ready ? "loading" : "ready";
      const points = entry?.points ?? [];
      const last = points.at(-1);
      const current = last && data.sample && matches(last, data.sample);
      return {
        ...data, windowMs: POOL_WINDOW_MS, poolTwap: current ? last.twap : null,
        history: { status, points: current || !data.sample || !last || last.timeMs < data.sample.poolTimeMs ? points : [] },
      } as const;
    },
  };
}

export type PoolDetail = Awaited<ReturnType<ReturnType<typeof poolService>["detail"]>>;
