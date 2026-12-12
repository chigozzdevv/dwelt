import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { feedApi, priceSnapshot, type FeedSource } from "./feed-api.js";
import type { PoolPriceReading } from "./oracle.js";
import { compositeFeeds, Dwelt, feeds, type Price } from "./sdk/index.js";

const feed = feeds["tUSDM/ADA"];
const output = "ab".repeat(32) + "#0";
const now = Date.now();
const reading: PoolPriceReading = {
  status: "live", twap: 1_614_224_501_427n, price: 1_622_500_000_000n, depth: 100_000_000n,
  observations: 12n, asOfMs: BigInt(now), lastObservationMs: BigInt(now - 45_000),
  lastObservationUpperMs: BigInt(now), windowMs: 1_894_000n, effectiveWindowMs: 1_894_000n,
  checkpoints: [], feedOutRef: output, nextObservationMs: BigInt(now + 5_000), spot: null,
};

const source = (read: FeedSource["read"]): FeedSource => ({
  read, feed, close() {},
  history: () => ({
    kind: "dwelt-native-history", network: feed.network, policyId: feed.policyId, feedName: feed.tokenName,
    scale: feed.scale, maxStalenessMs: String(feed.maxStalenessMs), status: "live", fetchedAtMs: String(now),
    points: [0, 1].map(i => ({
      output, observedAtMs: String(now - 45_000 + i), confirmedAtMs: String(now + i),
      price: "1000000", samplePrice: "1000001", twapAtConfirmation: i ? null : String(reading.twap),
      effectiveWindowMs: i ? null : String(reading.windowMs), continuityReset: Boolean(i),
      freshnessGapBefore: i ? { fromMs: String(now), toMs: String(now + 1) } : null,
    })),
  }),
});

let api: ReturnType<typeof feedApi> | undefined;
async function listen(read = async () => reading, pollMs = 60_000) {
  api = feedApi([source(read), {
    ...source(async () => ({ ...reading, status: "suspended", twap: null, price: 0n, depth: 0n, observations: 0n,
      sources: (["minswap-v2", "sundae-v3"] as const).map(protocol => ({
        protocol, tokens: 1_000n, lovelace: 10_000n, changedAfter: 0n, price: 100n, status: "thin" as const,
      })) })),
    feed: compositeFeeds["USDCx/ADA"],
  }], pollMs);
  api.server.listen(0, "127.0.0.1");
  await once(api.server, "listening");
  const address = api.server.address();
  if (!address || typeof address === "string") throw new Error("No test API");
  const baseUrl = "http://127.0.0.1:" + address.port;
  return { client: new Dwelt({ network: "preprod", baseUrl }), baseUrl };
}

afterEach(() => {
  api?.close();
  api = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps exact decimal prices for both token precisions, including small tMIN amounts", () => {
  expect(priceSnapshot(feed, reading).price).toBe("1.614224501427");
  expect(priceSnapshot(feeds["tMIN/ADA"], { ...reading, twap: 11768511576n }).price).toBe("0.000000011768511576");
  expect(priceSnapshot(feed, { ...reading, twap: 10_000_000_000_000n }).price).toBe("10");
  expect(() => priceSnapshot(feed, { ...reading, twap: null })).toThrow();
});

it("withholds unusable readings even if a cached provider reports a live TWAP", () => {
  for (const status of ["thin", "paused", "stale", "warming", "suspended"] as const) {
    expect(priceSnapshot(feed, { ...reading, status })).toMatchObject({ status, price: null, twap: null });
  }
  const past = BigInt(now - feed.maxStalenessMs);
  expect(priceSnapshot(feed, { ...reading, lastObservationMs: past, asOfMs: past }))
    .toMatchObject({ status: "stale", price: null, twap: null });
});

it("shares cached reads and serves bounded history with resets and gaps", async () => {
  const read = vi.fn(async () => reading);
  const { client, baseUrl } = await listen(read);
  const url = baseUrl + "/v1/feeds";
  expect(await (await fetch(url)).json()).toEqual([feed]);
  const [a, b] = await Promise.all([client.getPrice(feed.pair), client.getPrice(feed.pair)]);
  expect(a).toEqual(b);
  expect(a.price).toBe("1.614224501427");
  expect(read).toHaveBeenCalledOnce();
  expect((await client.getHistory(feed.pair, 1)).points).toEqual([
    expect.objectContaining({ price: null, twap: null, continuityReset: true, freshnessGapBefore: { fromMs: now, toMs: now + 1 } }),
  ]);
  expect((await client.getHistory(feed.pair)).points[0].price).toBe(a.price);
  for (const limit of ["0", "01", "2.1", "1441", "9&limit=9"]) {
    expect((await fetch(url + "/tUSDM-ADA/history?limit=" + limit)).status).toBe(400);
  }
  expect((await fetch(url + "/ADA-USD")).status).toBe(404);
  expect((await fetch(url, { method: "POST" })).status).toBe(405);
});

it("never forwards a provider failure or private credentials", async () => {
  const { baseUrl } = await listen(async () => { throw new Error("key-secret"); });
  for (const path of ["/health", "/v1/feeds/tUSDM-ADA", "/v1/feeds/tUSDM-ADA/stream"]) {
    const response = await fetch(baseUrl + path);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("key-secret");
  }
});

it("polls quickly through expiry and returns to normal after a confirmed update", async () => {
  vi.useFakeTimers({ now });
  const old = { ...reading, lastObservationMs: BigInt(now - feed.maxStalenessMs + 2_000) };
  const read = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(old).mockResolvedValue(reading);
  api = feedApi([source(read)]);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(4);
});

it("streams the latest state, changes and expiry, then unsubscribes", async () => {
  let current = reading;
  const { client } = await listen(async () => current, 20);
  const values: Price[] = [];
  const stop = client.subscribe(feed.pair, value => values.push(value));
  try {
    await vi.waitFor(() => expect(values.map(v => v.status)).toEqual(["live"]));
    current = { ...current, feedOutRef: "cd".repeat(32) + "#1" };
    await vi.waitFor(() => expect(values[1]?.output).toBe(current.feedOutRef));
    current = { ...current, status: "stale" };
    await vi.waitFor(() => expect(values[2]?.price).toBeNull());
    stop();
    current = reading;
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(values.map(v => v.status)).toEqual(["live", "live", "stale"]);
  } finally { stop(); }
});

it("rejects a different feed, wrong scale, and extended expiry", async () => {
  const client = new Dwelt({ network: "preprod" });
  for (const invalid of [{ network: "mainnet" }, { tokenName: "" }, { price: "40" }, { expiresAtMs: now + 9999999 }]) {
    vi.stubGlobal("fetch", async () => Response.json({ ...priceSnapshot(feed, reading), ...invalid }));
    await expect(client.getPrice(feed.pair)).rejects.toThrow();
  }
});

it("expires the last event while disconnected, resumes after backoff and cancels retries", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const price = priceSnapshot(feed, { ...reading, lastObservationMs: BigInt(now - feed.maxStalenessMs + 100) });
  const next = priceSnapshot(feed, reading);
  const respond = (value: Price) => new Response(new ReadableStream({
    start(c) {
      const data = new TextEncoder().encode(": test\r\n\r\ndata: " + JSON.stringify(value) + "\r\n\r\n");
      for (const piece of [data.slice(0, 16), data.slice(16, -1), data.slice(-1)]) c.enqueue(piece);
      c.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const request = vi.fn().mockResolvedValueOnce(respond(price)).mockResolvedValueOnce(respond(next));
  vi.stubGlobal("fetch", request);
  const events: Price[] = [];
  const onError = vi.fn();
  const cancel = new AbortController();
  new Dwelt({ network: "preprod" }).subscribe(feed.pair, value => events.push(value), { onError, signal: cancel.signal });
  await vi.advanceTimersByTimeAsync(101);
  expect(events.map(x => x.status)).toEqual(["live", "stale"]);
  expect(onError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1300);
  expect(events.at(-1)).toEqual(next);
  cancel.abort();
  await vi.advanceTimersByTimeAsync(400_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(events).toHaveLength(3);
});

it("pins USDCx to the composite API and never exposes its suspended price", async () => {
  const { client, baseUrl } = await listen();
  const pair = "USDCx/ADA";
  const v2 = new Dwelt({ network: "preprod", version: "v2", baseUrl });
  expect(await (await fetch(baseUrl + "/v2/feeds")).json()).toEqual([compositeFeeds[pair]]);
  expect((await fetch(baseUrl + "/v1/feeds/USDCx-ADA")).status).toBe(404);
  await expect(client.getPrice(pair)).rejects.toThrow("Unknown Dwelt pair");
  expect(await v2.getPrice(pair)).toMatchObject({
    pair, policyId: compositeFeeds[pair].policyId, price: null, twap: null, status: "suspended",
    sources: [{ protocol: "minswap-v2", status: "thin" }, { protocol: "sundae-v3", status: "thin" }],
  });
});

it("reports source eligibility without exposing a price on quorum loss", async () => {
  const { client } = await listen(async () => ({ ...reading, status: "suspended", sources: [{
    protocol: "sundae-v3", tokens: 1000n, lovelace: 10000n, changedAfter: 0n, price: 100n, status: "inactive",
  }] }));
  expect(await client.getPrice(feed.pair)).toMatchObject({ status: "suspended", price: null, twap: null,
    sources: [{ protocol: "sundae-v3", depth: "10000", status: "inactive", changedAfterMs: null }] });
});
