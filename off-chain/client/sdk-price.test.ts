import { readFileSync } from "node:fs";
import { compositeFeeds, Dwelt, feeds, type Price } from "dwelt-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { sdkQuote, type DemoConfig } from "./native-feed";
import { sdkFeed, watchPrice } from "./sdk-price";

const pair = "tUSDM/ADA";
const feed = feeds[pair];
const reading: Price = {
  ...feed, status: "live", price: "1.624", twap: "1624000000000", observedAtMs: 1_000_000,
  expiresAtMs: 1_360_000, effectiveWindowMs: 1_800_000, asOfMs: 1_010_000, output: "a".repeat(64) + "#0",
};

afterEach(() => { vi.restoreAllMocks(); });

it.each([
  ["preprod", feeds["tMIN/ADA"]],
  ["preprod-tusdm", feed],
  ["preprod-usdcx-v2", compositeFeeds["USDCx/ADA"]],
] as const)("pins the SDK to %s and rejects a mismatched deployment", (name, expected) => {
  const file = new URL(`../../deployments/${name}.json`, import.meta.url);
  const deployment = JSON.parse(readFileSync(file, "utf8"));
  const nativeIdentity = { address: expected.address, policyId: expected.policyId, feedName: expected.tokenName };
  const config: DemoConfig = { feed: deployment, deployment: null, network: "preprod", kind: "blockfrost", connected: true, nativeIdentity };
  expect(sdkFeed(config)).toBe(expected);
  expect(sdkFeed({ ...config, network: "devnet" })).toBeUndefined();
  expect(sdkFeed({ ...config, nativeIdentity: { ...nativeIdentity, policyId: "" } })).toBeUndefined();
  expect(sdkFeed({ ...config, feed: { ...deployment, maxStalenessMs: 720_000 } })).toBeUndefined();
});

it("quotes from scaled integers and invalidates a price at the exact expiry boundary", () => {
  expect(sdkQuote(reading, 1_359_999).price).toBe(1_624_000_000_000n);
  expect(sdkQuote(reading, 1_360_000)).toMatchObject({ status: "stale", price: null });
  expect(sdkQuote(reading, 999_999)).toMatchObject({ status: "future", price: null });
  for (const status of ["warming", "stale", "paused", "suspended", "thin"] as const) {
    expect(sdkQuote({ ...reading, status, price: null, twap: null, effectiveWindowMs: null }, 1_010_000).price).toBeNull();
  }
});

it("uses the SDK snapshot during a stream failure without overwriting a recovered or switched market", async () => {
  const close = vi.fn();
  const subscribe = vi.spyOn(Dwelt.prototype, "subscribe").mockReturnValue(close);
  const get = vi.spyOn(Dwelt.prototype, "getPrice").mockResolvedValue(reading);
  const update = vi.fn();
  const stop = watchPrice(feed, update);
  const [selected, publish, options] = subscribe.mock.calls[0];
  expect(selected).toBe(pair);
  const retry = () => options!.onError!(new Error("offline"));
  await retry();
  expect(get).toHaveBeenCalledWith(pair);
  expect(update).toHaveBeenCalledWith({ feed, value: reading });
  get.mockRejectedValueOnce(new Error("offline"));
  await retry();
  expect(update).toHaveBeenLastCalledWith({ feed, failed: true });
  retry();
  publish({ ...reading, status: "paused", price: null, twap: null, effectiveWindowMs: null });
  await Promise.resolve();
  retry();
  stop();
  await Promise.resolve();
  expect(update).toHaveBeenCalledTimes(3);
  expect(update.mock.lastCall?.[0].value.status).toBe("paused");
  expect(close).toHaveBeenCalledOnce();
});
