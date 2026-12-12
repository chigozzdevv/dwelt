import { mConStr0, serializeData } from "@meshsdk/core";
import { expect, it, vi } from "vitest";
import { POOLS } from "./feed-catalog.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";
import { poolAverages, poolHistory } from "./pool-history.js";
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

it("never presents the previous average as the current price while history catches up", async () => {
  let now = poolTimeMs;
  const samples = new Map([[feed.baseSymbol, current]]);
  const service = poolService(async () => samples, async () => poolHistory(feed, current, transactions), () => now);
  await service.detail(feed);
  await service.detail(feed);
  now += 31_000;
  samples.set(feed.baseSymbol, { ...current, poolOutRef: hash(4) + "#1", poolTimeMs: now, tipTimeMs: now });
  const data = await service.detail(feed);
  expect(data.history.status).toBe("loading");
  expect(data.history.points).toHaveLength(3);
  expect(data.poolTwap).toBeNull();
});
