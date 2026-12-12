import { expect, it } from "vitest";
import { MAINNET_FEEDS, pairId, POOLS } from "../src/feed-catalog.js";
import { poolService } from "../src/pool-service.js";
import { displayPrice } from "../src/price-scale.js";
import { selectedFeed } from "./feed-requests";
import { parsePool } from "./pool-feed";

const stringify = (data: unknown) => JSON.stringify(data, (_, value) => typeof value === "bigint" ? value.toString() : value);

it("maps all 12 links without confusing testnet tMIN, native MIN or USD quotes", () => {
  const pairs = MAINNET_FEEDS.map(pairId);
  expect(pairs).toEqual(["night-ada", "usdm-ada", "usda-ada", "iag-ada", "snek-ada", "min-ada",
    "djed-ada", "strike-ada", "iusd-ada", "lq-ada", "usdcx-ada", "wmtx-ada"]);
  expect(new Set(MAINNET_FEEDS.map(feed => feed.source.lpName)).size).toBe(12);
  for (const feed of MAINNET_FEEDS) expect(selectedFeed("?pair=" + pairId(feed))?.pool).toBe(feed);
  expect(selectedFeed("?pair=tmin-ada")).toBeUndefined();
  expect(selectedFeed("?pair=usdcx-usd")).toBeUndefined();
  expect(selectedFeed("?pair=iUSD-ADA")?.pool).toBe(POOLS.iUSD);
  expect(displayPrice(2_500_000_000_000_000n, POOLS.SNEK.baseDecimals, 6)).toBe(0.0025);
});

it("pins pool data to the selected market and prevents mismatched history", async () => {
  const now = Date.now();
  const sample = { poolTimeMs: now, tipTimeMs: now, blockHeight: 100, depth: 90_000_000_000n,
    poolOutRef: "c".repeat(64) + "#1", spot: 500_000_000_000n };
  const point = { spot: sample.spot, timeMs: now, depth: sample.depth, output: sample.poolOutRef, twap: null };
  const service = poolService(async () => new Map([["MIN", sample]]), async () => [point]);
  await service.detail(POOLS.MIN);
  await new Promise(resolve => setTimeout(resolve, 0));
  const data = await service.detail(POOLS.MIN);
  expect(data.history.status).toBe("ready");
  expect(parsePool(stringify(data), POOLS.MIN).sample).toEqual(sample);
  expect(() => parsePool(stringify(data), POOLS.LQ)).toThrow();
  for (const changes of [
    { network: "preprod" }, { source: POOLS.USDA.source }, { baseDecimals: 0 }, { priceScale: 1000n },
    { history: { ...data.history, points: [point, point] } }, { poolTwap: 1000n },
    { sample: { ...sample, spot: 0n } }, { sample: { ...sample, poolTimeMs: now - 1 } },
  ]) expect(() => parsePool(stringify({ ...data, ...changes }), POOLS.MIN)).toThrow();
});
