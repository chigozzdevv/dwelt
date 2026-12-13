import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mConStr0, serializeData } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";
import { MAINNET_FEEDS, POOLS } from "./feed-catalog.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";
import { poolAverages, poolHistory, readPoolHistory } from "./pool-history.js";
import { poolService } from "./pool-service.js";

const origin = 1_800_000_000;
const feed = POOLS.MIN;
const { source } = feed;
const reserve = 100_000_000_000n;
const hash = (n: number) => n.toString(16).padStart(64, "0");

function output(index: number, ada = BigInt(index) * reserve) {
  return {
    tx_hash: hash(index), tx_index: 0, address: feed.poolAddress, value: String(ada),
    inline_datum: { bytes: serializeData(mConStr0([
      mConStr0([]), assetData(ADA), assetData(source.base), 1, ada, reserve, 30, 30, mConStr0([]), mConStr0([]),
    ]), "Mesh") },
    asset_list: [
      { policy_id: source.authPolicy, asset_name: source.authName, quantity: "1" },
      { policy_id: source.authPolicy, asset_name: source.lpName, quantity: "100" },
      { policy_id: source.base.policyId, asset_name: source.base.tokenName, quantity: String(reserve) },
    ],
  };
}

const transactions = [1, 2, 3].map(i => ({
  tx_hash: hash(i), tx_timestamp: origin + i * 900, absolute_slot: i * 900, tx_block_index: 0,
  inputs: i > 1 ? [output(i - 1)] : [], outputs: [output(i)],
}));
const poolTimeMs = (origin + 2700) * 1000;
const current = { spot: 3n * PRICE_SCALE, depth: reserve * 3n, poolOutRef: hash(3) + "#0",
  poolTimeMs, tipTimeMs: poolTimeMs, blockHeight: 1234 };

afterEach(() => vi.unstubAllGlobals());

it("restores verified charts as delayed until rechecked and discards expired snapshots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dwelt-pools-"));
  const samples = new Map([[feed.baseSymbol, current]]);
  const points = poolHistory(feed, current, transactions);
  const backfill = vi.fn(async () => points);
  const fresh = poolService(async () => samples, backfill, () => poolTimeMs);
  const stop = fresh.start(dir);
  try {
    await fresh.detail(feed, true);
    stop();
    const check = Promise.withResolvers<typeof samples>();
    const restored = poolService(() => check.promise, backfill, () => poolTimeMs + 1_000);
    const close = restored.start(dir);
    try {
      expect(await restored.detail(feed)).toMatchObject({
        status: "delayed", sample: current, history: { status: "ready", points },
      });
      check.resolve(samples);
      await check.promise;
      expect((await restored.detail(feed)).status).toBe("recent");
      expect(backfill).toHaveBeenCalledTimes(1);
    } finally {
      close();
    }
    const offline = poolService(async () => new Map(), backfill, () => poolTimeMs + 601_000);
    const finish = offline.start(dir);
    try {
      expect(await offline.detail(feed)).toMatchObject({ sample: null, poolTwap: null, history: { points: [] } });
    } finally {
      finish();
    }
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("warms every pool before selection and skips unchanged outputs on subsequent passes", async () => {
  vi.useFakeTimers({ now: poolTimeMs });
  const quotes = vi.fn(async () => new Map(MAINNET_FEEDS.map(item => [item.baseSymbol, current])));
  const points = poolHistory(feed, current, transactions);
  const backfill = vi.fn(async () => points);
  const service = poolService(quotes, backfill);
  const stop = service.start();
  try {
    await vi.advanceTimersByTimeAsync(100_000);
    expect(quotes).toHaveBeenCalledTimes(4);
    expect(backfill).toHaveBeenCalledTimes(MAINNET_FEEDS.length);
    for (const item of MAINNET_FEEDS) {
      expect((await service.detail(item)).history).toEqual({ status: "ready", points });
    }
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(quotes).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("keeps a foreground read available while a background pool is slow", async () => {
  vi.useFakeTimers({ now: poolTimeMs });
  const pending = Promise.withResolvers<void>();
  const points = poolHistory(feed, current, transactions);
  const backfill = vi.fn(async () => points).mockImplementationOnce(async () => {
    await pending.promise;
    return points;
  });
  const service = poolService(async () => new Map(MAINNET_FEEDS.map(item => [item.baseSymbol, current])), backfill);
  const stop = service.start();
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    const catalogue = await service.list(true);
    expect(catalogue.find(item => item.id === "lq-ada")).toMatchObject({
      sample: current, poolTwap: null, history: { status: "loading", points: [] },
    });
    expect(backfill).toHaveBeenCalledTimes(1);
    expect((await service.detail(POOLS.NIGHT)).history.status).toBe("loading");
    expect((await service.detail(POOLS.LQ, true)).history.status).toBe("ready");
    expect(backfill).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    pending.resolve();
    vi.useRealTimers();
  }
});

it("walks predecessors from the pinned head and time-weights the prior states only", () => {
  const points = poolHistory(feed, current, transactions.toReversed());
  expect(points.map(point => point.twap)).toEqual([null, null, PRICE_SCALE * 3n / 2n]);
  expect(poolHistory(feed, current, [transactions[0], transactions[2]])).toHaveLength(1);
  expect(() => poolHistory(POOLS.LQ, current, transactions)).toThrow();
  expect(() => poolHistory(feed, { ...current, spot: current.spot + 1n }, transactions)).toThrow();
  expect(() => poolHistory(feed, current, [...transactions, transactions[0]])).toThrow();
  const wrong = { ...transactions[2], inputs: [output(2, 8n * reserve)] };
  expect(() => poolHistory(feed, current, [transactions[1], wrong])).toThrow();
});

it("withholds averages across long gaps and windows without two distinct changes", () => {
  const states = poolHistory(feed, current, transactions);
  expect(poolAverages(states.map(point => ({ ...point, spot: 1n, depth: reserve }))).at(-1)?.twap).toBeNull();
  const old = { ...states[0], timeMs: states[0].timeMs - 1_800_000 };
  expect(poolAverages([old, ...states.slice(1)]).at(-1)?.twap).toBeNull();
  const moved = { ...states[1], timeMs: states[1].timeMs + 450_000 };
  expect(poolAverages([states[0], moved, states[2]]).at(-1)?.twap).toBe(PRICE_SCALE * 5n / 4n);
});

it("only reuses previous states through a checked predecessor with the same output, time and reserves", async () => {
  const ids = transactions.map(tx => ({ tx_hash: tx.tx_hash, block_time: tx.tx_timestamp })).reverse();
  const previous = poolHistory(feed, current, transactions).slice(0, 2);
  const request = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/asset_txs")) return Response.json(ids);
    const hashes = new Set(JSON.parse(String(init.body))._tx_hashes);
    return Response.json(transactions.filter(tx => hashes.has(tx.tx_hash)));
  });
  vi.stubGlobal("fetch", request);
  expect(await readPoolHistory(feed, current, previous)).toEqual(poolHistory(feed, current, transactions));
  expect(JSON.parse(String(request.mock.calls[1][1].body))._tx_hashes).toEqual([hash(3), hash(2)]);
  const changed = { ...previous[1], depth: previous[1].depth + 1n };
  const points = await readPoolHistory(feed, current, [previous[0], changed]);
  expect(points.map(point => point.output)).toEqual([hash(2) + "#0", hash(3) + "#0"]);
  expect(points.at(-1)?.twap).toBeNull();
  const rollback = { ...previous[1], timeMs: previous[1].timeMs - 1_000 };
  expect(await readPoolHistory(feed, current, [previous[0], rollback])).toEqual(poolHistory(feed, current, transactions));
  expect(JSON.parse(String(request.mock.calls[5][1].body))._tx_hashes).toEqual([hash(3), hash(2), hash(1)]);
});

it("rejects incomplete responses so the next retry can recover missing history", async () => {
  const ids = transactions.map(tx => ({ tx_hash: tx.tx_hash, block_time: tx.tx_timestamp }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(ids))
    .mockResolvedValueOnce(Response.json([transactions[0], transactions[2]])));
  await expect(readPoolHistory(feed, current)).rejects.toThrow("Incomplete pool transaction details");
});

it("shares batch reads, isolates histories and expires cached data during outages", async () => {
  let now = poolTimeMs;
  const list = vi.fn(async () => new Map([[feed.baseSymbol, current]]));
  const history = vi.fn(async () => poolHistory(feed, current, transactions));
  const service = poolService(list, history, () => now);
  const [first, prices] = await Promise.all([service.detail(feed), service.list()]);
  expect(list).toHaveBeenCalledTimes(1);
  expect(prices).toHaveLength(12);
  expect(first.history.status).toBe("loading");
  expect((await service.detail(POOLS.LQ)).sample).toBeNull();
  expect((await service.detail(feed)).poolTwap).toBe(PRICE_SCALE * 3n / 2n);
  expect(history).toHaveBeenCalledTimes(1);
  now += 35_000;
  list.mockRejectedValue(new Error("provider offline"));
  expect((await service.detail(feed)).status).toBe("delayed");
  now += 601_000;
  expect(await service.detail(feed)).toMatchObject({ status: "unavailable", sample: null, history: { points: [] } });
});

it("returns the spot immediately and wakes history readers together when the shared backfill finishes", async () => {
  const start = Promise.withResolvers<void>();
  const history = vi.fn(async () => {
    await start.promise;
    return poolHistory(feed, current, transactions);
  });
  const service = poolService(async () => new Map([[feed.baseSymbol, current]]), history, () => poolTimeMs);
  const first = await service.detail(feed);
  expect(first.sample).toEqual(current);
  expect(first.history.status).toBe("loading");
  const readers = Promise.all([service.detail(feed, true), service.detail(feed, true)]);
  expect((await service.detail(feed)).history.status).toBe("loading");
  start.resolve();
  for (const result of await readers) {
    expect(result.history.status).toBe("ready");
    expect(result.poolTwap).toBe(PRICE_SCALE * 3n / 2n);
  }
  expect(history).toHaveBeenCalledTimes(1);
});

it("bounds a slow history wait and rechecks the pool before returning the result", async () => {
  vi.useFakeTimers();
  try {
    let now = poolTimeMs;
    const start = Promise.withResolvers<void>();
    const samples = new Map([[feed.baseSymbol, current]]);
    const service = poolService(async () => samples, async () => {
      await start.promise;
      return poolHistory(feed, current, transactions);
    }, () => now);
    const slow = service.detail(feed, true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await slow).history.status).toBe("loading");
    const retry = service.detail(feed, true);
    await vi.advanceTimersByTimeAsync(1);
    now += 31_000;
    samples.clear();
    await service.list();
    start.resolve();
    expect(await retry).toMatchObject({ sample: null, poolTwap: null, history: { status: "unavailable", points: [] } });
  } finally {
    vi.useRealTimers();
  }
});

it("never presents the previous average as the current price while history catches up", async () => {
  let now = poolTimeMs;
  const samples = new Map([[feed.baseSymbol, current]]);
  const service = poolService(async () => samples, async () => poolHistory(feed, current, transactions), () => now);
  await service.detail(feed);
  await service.detail(feed);
  now += 31_000;
  samples.set(feed.baseSymbol, { ...current, poolOutRef: hash(4) + "#1", poolTimeMs: now, tipTimeMs: now });
  const catalogue = await service.list(true);
  expect(catalogue.find(item => item.id === "min-ada")).toMatchObject({ poolTwap: null, history: { status: "loading" } });
  const data = await service.detail(feed);
  expect(data.history.status).toBe("loading");
  expect(data.history.points).toHaveLength(3);
  expect(data.poolTwap).toBeNull();
});

it("returns cached reads while one shared refresh runs and clears pools excluded by the next result", async () => {
  let now = poolTimeMs;
  const initial = new Map([[feed.baseSymbol, current]]);
  let complete!: (value: typeof initial) => void;
  const refresh = new Promise<typeof initial>(resolve => { complete = resolve; });
  const load = vi.fn(async () => initial).mockResolvedValueOnce(initial).mockReturnValueOnce(refresh);
  const service = poolService(load, async () => poolHistory(feed, current, transactions), () => now);
  await service.detail(feed);
  now += 31_000;
  const [cached, prices] = await Promise.all([service.detail(feed), service.list()]);
  expect(cached.checkedAtMs).toBe(poolTimeMs);
  expect(cached.sample).toEqual(current);
  expect(prices.find(row => row.baseSymbol === feed.baseSymbol)?.sample).toEqual(current);
  expect(load).toHaveBeenCalledTimes(2);
  now += 30_000;
  expect((await service.detail(feed)).status).toBe("delayed");
  complete(new Map());
  await refresh;
  expect(await service.detail(feed)).toMatchObject({ status: "unavailable", sample: null, poolTwap: null });
});
