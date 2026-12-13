import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MAINNET_FEEDS, pairId, POOLS } from "../src/feed-catalog.js";
import { poolService } from "../src/pool-service.js";
import { displayPrice } from "../src/price-scale.js";
import { selectedFeed } from "./feed-requests";
import { FeedPicker } from "./feed-picker";
import { parsePool } from "../src/pool-data.js";
import { cachedPool, prefetchPools } from "./pool-feed";

const stringify = (data: unknown) => JSON.stringify(data, (_, value) => typeof value === "bigint" ? value.toString() : value);

it("lists one option per pair and keeps explicit oracle links scoped to the selected asset", () => {
  const picker = (id: string, network?: "devnet") => renderToStaticMarkup(createElement(FeedPicker,
    { id, name: "Pair", network, primary: "TEST/ADA", onSelect() {} }));
  for (const id of ["", "tusdm-ada", "tmin-ada-v2", "tusdm-ada-v2", "usdcx-ada-v2", "usdcx-ada"]) {
    const html = picker(id);
    const groups = html.split("</optgroup>");
    expect(groups).toHaveLength(3);
    expect(html.match(/Preprod/g)).toHaveLength(1);
    expect(groups[0].match(/<option /g)).toHaveLength(3);
    expect(groups[0]).toContain('value="usdcx-ada-v2"');
    expect(groups[1]).toContain("Mainnet · Read-only pools");
    expect(groups[1]).toContain('value="usdcx-ada"');
    expect(groups[1].match(/<option /g)).toHaveLength(12);
    expect(groups[1].indexOf("DJED/ADA")).toBeLessThan(groups[1].indexOf("NIGHT/ADA"));
    expect(html).toContain(`value="${id}" selected=""`);
    expect(html).not.toMatch(/Oracle version|\bV[12]\b/);
    if (id !== "tmin-ada-v2") expect(groups[0]).toContain('value=""');
    if (id !== "tusdm-ada-v2") expect(groups[0]).toContain('value="tusdm-ada"');
  }
  expect(picker("", "devnet")).toContain("TEST/ADA");
  expect(picker("", "devnet")).not.toMatch(/Preprod|Oracle version/);
});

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

it("prefetches quotes in one batch and only reuses a chart for the same pool output", async () => {
  let now = Date.now() - 10_000;
  const sample = { poolTimeMs: now, tipTimeMs: now, blockHeight: 100, depth: 90_000_000_000n,
    poolOutRef: "a".repeat(64) + "#1", spot: 500_000_000_000n };
  const point = { spot: sample.spot, timeMs: now, depth: sample.depth, output: sample.poolOutRef, twap: null };
  const quotes = async () => new Map([["NIGHT", sample], ["LQ", sample], ["MIN", sample]]);
  const service = poolService(quotes, async () => [point], () => now);
  const stored = await service.detail(POOLS.NIGHT, true);
  const getItem = vi.fn(() => stringify(stored));
  const setItem = vi.fn();
  vi.stubGlobal("sessionStorage", { getItem, setItem });
  try {
    expect(cachedPool(POOLS.NIGHT, now)?.history.status).toBe("ready");
    expect(cachedPool(POOLS.LQ, now)).toBeUndefined();
    expect(cachedPool(POOLS.NIGHT, now - 1)).toBeUndefined();
    now += 5_000;
    const warmed = poolService(quotes, async () => [point], () => now);
    await warmed.detail(POOLS.MIN, true);
    const rows = await warmed.list(true);
    const request = vi.fn(async () => new Response(stringify(rows)));
    vi.stubGlobal("fetch", request);
    await Promise.all([prefetchPools(), prefetchPools()]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/feeds/mainnet?history=cached", expect.anything());
    expect(cachedPool(POOLS.MIN, now)?.history).toEqual({ status: "ready", points: [point] });
    expect(setItem).toHaveBeenCalledWith("dwelt:mainnet-pool:min-ada", expect.any(String));
    expect(cachedPool(POOLS.LQ, now)).toMatchObject({ sample, poolTwap: null, history: { points: [] } });
    expect(cachedPool(POOLS.NIGHT, now)?.history.points).toEqual([point]);
    const output = "b".repeat(64) + "#1";
    getItem.mockReturnValue(stringify({ ...stored, sample: { ...sample, poolOutRef: output },
      history: { ...stored.history, points: [{ ...point, output }] } }));
    expect(cachedPool(POOLS.NIGHT, now)?.history.points).toEqual([]);
    expect(cachedPool(POOLS.NIGHT, now + 600_000)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
