import { mConStr0, serializeData } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";

import { koios } from "./chain-reads.js";
import { MAINNET_FEEDS, POOLS, type MainnetFeed } from "./feed-catalog.js";
import { readMainnetPools } from "./mainnet-pools.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";
import { DEFAULT_PARAMS } from "./settings.js";

const now = 1_800_000_000;
const tip = { block_height: 14_000_000, block_time: now - 25 };
const depth = BigInt(DEFAULT_PARAMS.minDepth);

function output({ source, poolAddress }: MainnetFeed, ada = depth) {
  const datum = serializeData(mConStr0([
    mConStr0([]), assetData(ADA), assetData(source.base), 1, ada, depth * 2n, 30, 30, mConStr0([]), mConStr0([]),
  ]), "Mesh");
  return {
    address: poolAddress, tx_hash: source.lpName, tx_index: 1, is_spent: false,
    block_height: tip.block_height - 500, block_time: now - 10_000, inline_datum: { bytes: datum },
    value: (ada + 2_000_000n).toString(),
    asset_list: [
      { policy_id: source.authPolicy, asset_name: source.authName, quantity: "1" },
      { policy_id: source.authPolicy, asset_name: source.lpName, quantity: "100" },
      { policy_id: source.base.policyId, asset_name: source.base.tokenName, quantity: (depth * 2n).toString() },
    ],
  };
}

function mockChain(rows: unknown[], tips: unknown[] = [tip]) {
  vi.spyOn(Date, "now").mockReturnValue(now * 1_000);
  const request = vi.fn(async (url: URL, init: RequestInit) =>
    Response.json(url.pathname.endsWith("/tip") ? tips : rows));
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("retries a transient timeout once with a fresh attempt signal", async () => {
  vi.stubEnv("DWELT_CHAIN_DOH", "0");
  const request = mockChain([output(POOLS.MIN)]);
  request.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  expect((await readMainnetPools()).size).toBe(1);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[1][0]).toEqual(request.mock.calls[0][0]);
  expect(request.mock.calls[1][1].signal).not.toBe(request.mock.calls[0][1].signal);
});

it("bounds provider retries and respects rate limits and caller cancellation", async () => {
  const request = vi.fn(async () => Response.json([]));
  const controller = new AbortController();
  const read = () => koios("tip", undefined, "mainnet", { signal: controller.signal, request, retry: true });
  request.mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 504 }));
  await expect(read()).rejects.toThrow("HTTP 504");
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "12" } }));
  await expect(read()).rejects.toThrow("HTTP 503");
  request.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(read()).rejects.toThrow("HTTP 429");
  request.mockResolvedValueOnce(Response.json({}));
  await expect(read()).rejects.toThrow("unexpected response");
  controller.abort();
  await expect(read()).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(5);
});

it("batches the pinned LP tokens and preserves the pool output time independently of tip freshness", async () => {
  const request = mockChain(MAINNET_FEEDS.map(feed => output(feed)).reverse());
  const samples = await readMainnetPools();
  expect(request).toHaveBeenCalledTimes(2);
  const [url, init] = request.mock.calls[0];
  expect(url.href).toBe(`https://api.koios.rest/api/v1/asset_utxos?is_spent=eq.false&address=eq.${POOLS.NIGHT.poolAddress}`);
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({
    _asset_list: MAINNET_FEEDS.map(({ source }) => [source.authPolicy, source.lpName]), _extended: true,
  });
  expect(request.mock.calls[1][0].href).toBe("https://api.koios.rest/api/v1/tip");
  expect(samples.size).toBe(12);
  for (const feed of MAINNET_FEEDS) {
    expect(samples.get(feed.baseSymbol)).toEqual({
      spot: PRICE_SCALE / 2n, depth, poolOutRef: `${feed.source.lpName}#1`,
      poolTimeMs: (now - 10_000) * 1_000, blockHeight: tip.block_height, tipTimeMs: tip.block_time * 1_000,
    });
  }
});

it("isolates unavailable, ambiguous, unauthenticated, thin and inconsistent pools", async () => {
  const mismatched = output(POOLS.iUSD);
  mismatched.inline_datum = output(POOLS.MIN).inline_datum;
  const counterfeit = output(POOLS.SNEK);
  counterfeit.asset_list[0].quantity = "2";
  const duplicate = output(POOLS.DJED);
  duplicate.asset_list.push(duplicate.asset_list[0]);
  mockChain([
    output(POOLS.LQ), { ...output(POOLS.LQ), tx_index: 2 },
    mismatched, counterfeit, duplicate, output(POOLS.USDM, depth - 1n),
    { ...output(POOLS.IAG), is_spent: true },
    { ...output(POOLS.USDA), block_time: tip.block_time + 1 },
    { ...output(POOLS.STRIKE), block_height: tip.block_height + 1 },
    { ...output(POOLS.USDCx), value: "1" },
    { ...output(POOLS.WMTX), inline_datum: null },
    { ...output(POOLS.NIGHT), address: "another address" },
    null, output(POOLS.MIN),
  ]);
  expect([...(await readMainnetPools()).keys()]).toEqual(["MIN"]);
});

it("rejects stale, future, ambiguous and malformed mainnet tips", async () => {
  for (const tips of [[], [tip, tip], [{ ...tip, block_time: now - 181 }], [{ ...tip, block_time: now + 1 }], [{}]]) {
    mockChain([output(POOLS.MIN)], tips);
    await expect(readMainnetPools()).rejects.toThrow("stale or invalid mainnet tip");
  }
});
