import { expect, it, vi } from "vitest";
import { PREPROD_MINSWAP_V2 } from "../src/feed-catalog.js";
import { nativeRequests, selectedFeed } from "./feed-requests";
import { collateralReading, loadConfig, loadSnapshot, pollWhileVisible, poolLiquidity, priceRefreshDelay, type DemoConfig, type FeedSnapshot } from "./native-feed";

const seed = { txHash: "a".repeat(64), outputIndex: 0 };
const feedName = "b".repeat(56), policyId = "c".repeat(56), address = "addr_test_oracle";
const base = { policyId: "d".repeat(56), tokenName: "4d494e" }, quote = { policyId: "", tokenName: "" };
const deployment = {
  network: "preprod", feedVersion: "native" as const, feedName, baseSymbol: "tMIN", baseDecimals: 0, quoteDecimals: 6,
  settings: { authKeyHash: "1".repeat(56), seedUtxo: seed, applyDelay: 0 }, poolAddress: "addr_test_pool",
  source: { base, quote, poolScriptHash: "2".repeat(56), authPolicy: "3".repeat(56), authName: "4d", lpName: null },
  warmup: 5, maxStalenessMs: 360_000, windowMs: 1_800_000,
};
const config: DemoConfig = { network: "preprod", kind: "blockfrost", connected: false, deployment: null,
  feed: deployment, nativeIdentity: { policyId, feedName, address } };
const observed = 2_000_000n;
const snapshot: FeedSnapshot = {
  deployment, network: "preprod", identity: { address, policyId, tokenName: feedName },
  reading: { status: "live", price: 13n, twap: 12n, depth: 15n, asOfMs: observed, lastObservationMs: observed,
    lastObservationUpperMs: observed + 1000n, nextObservationMs: observed + 60_000n, observations: 6n,
    checkpoints: [], windowMs: 1_800_000n, spot: 14n, feedOutRef: `${seed.txHash}#0`,
    nativeReading: { twap: 12n, confirmed: 13n, base, quote, depth: 15n, confirmations: 6n,
      asOfMs: observed, effectiveWindowMs: 1_800_000n } },
};
const now = Number(observed) + 1;
const feedPrice = nativeRequests[""].price;

it("retries a dropped GET once but never retries rejected data or an abandoned market", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(new Response("current")).mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", fetch);
  try {
    const controller = new AbortController();
    const pool = nativeRequests[""].pool;
    const read = pool.read(controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    expect(await (await read).text()).toBe("current");
    expect((await pool.read(controller.signal)).status).toBe(503);
    const cancelled = expect(pool.read(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(500);
    await cancelled;
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("resumes immediately on reconnect or tab return without overlapping reads or polling a hidden market", async () => {
  vi.useFakeTimers();
  const tab = Object.assign(new EventTarget(), { hidden: false });
  const browser = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  vi.stubGlobal("document", tab);
  vi.stubGlobal("window", browser);
  const controller = new AbortController();
  const read = vi.fn(async () => 6_000);
  try {
    pollWhileVisible(read, controller.signal);
    browser.dispatchEvent(new Event("online"));
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    browser.dispatchEvent(new Event("online"));
    expect(read).toHaveBeenCalledTimes(2);
    tab.hidden = true;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(read).toHaveBeenCalledTimes(2);
    tab.hidden = false;
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(read).toHaveBeenCalledTimes(4);
    controller.abort();
    browser.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(read).toHaveBeenCalledTimes(4);
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("uses the preloaded collateral reading without a separate pool spot lookup", async () => {
  const price = { ...snapshot, reading: { ...snapshot.reading, spot: null } };
  const body = JSON.stringify(price, (_, value) => typeof value === "bigint" ? String(value) : value);
  const request = vi.fn(async (_path: string) => new Response(body));
  vi.stubGlobal("fetch", request);
  try {
    nativeRequests[""].collateral.preload();
    expect(await loadSnapshot(new AbortController().signal, "", "collateral")).toEqual(price);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe("/api/demo/collateral");
  } finally { vi.unstubAllGlobals(); }
});

it("refreshes sooner around the next observation and backs off during a prolonged outage", () => {
  const due = Number(snapshot.reading.nextObservationMs);
  const expiry = Number(observed) + deployment.maxStalenessMs;
  expect(priceRefreshDelay(snapshot, now)).toBe(20_000);
  expect(priceRefreshDelay(snapshot, due - 7_000)).toBe(7_000);
  expect(priceRefreshDelay(snapshot, due)).toBe(5_000);
  expect(priceRefreshDelay(snapshot, expiry + 1)).toBe(5_000);
  expect(priceRefreshDelay(snapshot, expiry + 61_000)).toBe(15_000);
  expect(priceRefreshDelay({ ...snapshot, reading: { ...snapshot.reading, status: "paused" } }, due)).toBe(15_000);
  expect(priceRefreshDelay({ ...snapshot, network: "devnet" }, due)).toBe(15_000);
});

it("distinguishes the native Preprod feeds from read-only mainnet pools", () => {
  expect(selectedFeed("")).toEqual({ native: "" });
  expect(selectedFeed("?pair=tUSDM-ADA")).toEqual({ native: "tusdm-ada" });
  for (const id of ["usdm-ada", "min-ada"]) expect(selectedFeed("?pair=" + id)?.native).toBeUndefined();
  for (const id of ["tusdm-usd", "tusdm-ada&pair=min-ada", "usdm-ada&pair=tusdm-ada", ""]) {
    expect(selectedFeed("?pair=" + id)).toBeUndefined();
  }
});

it("only reports a pending deployment when the config endpoint explicitly confirms it", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ code: "not_deployed" }, { status: 503 }))
    .mockResolvedValueOnce(new Response("Gateway unavailable", { status: 503 }));
  vi.stubGlobal("fetch", request);
  try {
    const signal = new AbortController().signal;
    nativeRequests["tusdm-ada"].config.preload();
    await expect(loadConfig(signal, "tusdm-ada")).rejects.toThrow("tUSDM/ADA is coming soon.");
    expect(request).toHaveBeenCalledTimes(1);
    await expect(loadConfig(signal, "tusdm-ada")).rejects.toThrow("Could not load the feed. Retrying…");
  } finally { vi.unstubAllGlobals(); }
});

it("accepts a tUSDM lending deployment only when the selected feed and its collateral match", async () => {
  const usdm = { ...deployment, baseSymbol: "tUSDM", baseDecimals: 6, feedName: "e".repeat(56),
    source: { ...deployment.source, base: { policyId: "f".repeat(56), tokenName: "0014df10745553444d" } } };
  const market = { kind: "lending", network: "preprod", seed, feed: usdm };
  const good = { ...config, feed: usdm, deployment: market, nativeIdentity: { address, policyId, feedName: usdm.feedName } };
  const request = vi.fn().mockImplementation(async () => Response.json(good));
  vi.stubGlobal("fetch", request);
  try {
    const signal = new AbortController().signal;
    expect(await loadConfig(signal, "tusdm-ada")).toEqual(good);
    await expect(loadConfig(signal, "")).rejects.toThrow("tMIN/ADA");
    for (const feed of [deployment, { ...usdm, source: deployment.source }, { ...usdm, baseDecimals: 0 },
      { ...usdm, windowMs: 1 }, { ...usdm, settings: { ...usdm.settings, applyDelay: 99 } },
      { ...usdm, registrationSeed: seed }]) {
      request.mockResolvedValueOnce(Response.json({ ...good, deployment: { ...market, feed } }));
      await expect(loadConfig(signal, "tusdm-ada")).rejects.toThrow("tUSDM/ADA");
    }
  } finally { vi.unstubAllGlobals(); }
});

it("isolates native preloads, cached prices and archive requests by feed", async () => {
  const signal = new AbortController().signal;
  const pair = "tusdm-ada";
  const token = { policyId: "f".repeat(56), tokenName: "745553444d" };
  const other = { ...deployment, baseSymbol: "tUSDM", baseDecimals: 6, feedName: "e".repeat(56),
    source: { ...deployment.source, base: token } };
  const usdmConfig = { ...config, feed: other, nativeIdentity: { address, policyId, feedName: other.feedName } };
  const usdm = { ...snapshot, deployment: other, identity: { ...snapshot.identity, tokenName: other.feedName },
    reading: { ...snapshot.reading, nativeReading: { ...snapshot.reading.nativeReading!, base: token } } };
  const encode = (data: unknown) => JSON.stringify(data, (_, val) => typeof val === "bigint" ? String(val) : val);
  const storage = new Map<string, string>();
  const request = vi.fn(async (path: string) => {
    if (path === "/api/demo/lending-config?pair=tusdm-ada") return Response.json(usdmConfig);
    if (path === "/api/demo/native-history?pair=tusdm-ada") return new Response("tUSDM history");
    if (path === "/api/feeds?pair=tusdm-ada") return new Response(encode(usdm));
    if (path === "/api/feeds") return new Response(encode(snapshot));
    throw new Error(path);
  });
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("sessionStorage", { setItem: storage.set.bind(storage) });
  try {
    const resources = nativeRequests[pair];
    resources.price.preload();
    feedPrice.preload();
    resources.history.preload();
    resources.config.preload();
    expect(await loadSnapshot(signal, "")).toEqual(snapshot);
    expect(await loadConfig(signal, pair)).toEqual(usdmConfig);
    expect(await loadSnapshot(signal, pair)).toEqual(usdm);
    expect(await (await resources.history.read(signal)).text()).toBe("tUSDM history");
    expect(request).toHaveBeenCalledTimes(4);
    expect(storage.get(nativeRequests[""].snapshotKey)).toBe(encode(snapshot));
    expect(storage.get(resources.snapshotKey)).toBe(encode(usdm));
    expect(collateralReading(usdmConfig, usdm, false, now).price).toBe(12n);
    expect(collateralReading(config, usdm, false, now).price).toBeNull();
    expect(collateralReading(usdmConfig, snapshot, false, now).price).toBeNull();
    request.mockResolvedValueOnce(Response.json(config))
      .mockResolvedValueOnce(Response.json({ ...usdmConfig, nativeIdentity: config.nativeIdentity }))
      .mockResolvedValueOnce(new Response(encode(snapshot)));
    await expect(loadConfig(signal, pair)).rejects.toThrow("tUSDM/ADA");
    await expect(loadConfig(signal, pair)).rejects.toThrow("tUSDM/ADA");
    await expect(loadSnapshot(signal, pair)).rejects.toThrow("tUSDM/ADA");
    expect(storage.get(resources.snapshotKey)).toBe(encode(usdm));
  } finally { vi.unstubAllGlobals(); }
});

it("consumes an early public read once and fetches a new reading for the next poll", async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response("first")).mockResolvedValueOnce(new Response("next"));
  vi.stubGlobal("fetch", request);
  try {
    const { signal } = new AbortController();
    feedPrice.preload();
    feedPrice.preload();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await (await feedPrice.read(signal)).text()).toBe("first");
    expect(await (await feedPrice.read(signal)).text()).toBe("next");
    expect(request).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

it("uses saved prices for display only while checking the pinned feed", () => {
  const read = (saved: FeedSnapshot, time = now) => collateralReading(config, undefined, false, time, saved);
  expect(read(snapshot)).toMatchObject({ status: "checking", reading: snapshot.reading, price: null });
  expect(read({ ...snapshot, network: "preview" })).toMatchObject({ status: "loading", reading: undefined, price: null });
  expect(read({ ...snapshot, identity: { ...snapshot.identity, address: "other" } })).toMatchObject({ reading: undefined, price: null });
  const malformed = { ...snapshot.reading, feedOutRef: [snapshot.reading.feedOutRef] } as unknown as FeedSnapshot["reading"];
  expect(read({ ...snapshot, reading: malformed })).toMatchObject({ reading: undefined, price: null });
  expect(read(snapshot, now + deployment.maxStalenessMs)).toMatchObject({ status: "stale", price: null });
  expect(collateralReading(config, undefined, true, now, snapshot)).toMatchObject({ status: "offline", price: null });
  expect(collateralReading(config, snapshot, false, now, { ...snapshot, network: "preview" })).toMatchObject({ status: "live", price: 12n });
});

it("shows the pinned feed while the transaction provider is offline", () => {
  expect(collateralReading(config, undefined, false, now)).toMatchObject({ status: "loading", price: null });
  expect(collateralReading(config, snapshot, false, now)).toMatchObject({ status: "live", price: 12n });
});

it("retains the verified quote on a failed refresh and disables price-dependent lending", () => {
  expect(collateralReading(config, snapshot, true, now)).toMatchObject({ status: "offline", reading: snapshot.reading, price: null });
  expect(collateralReading(config, snapshot, false, now + deployment.maxStalenessMs)).toMatchObject({ status: "stale", reading: snapshot.reading, price: null });
  expect(collateralReading(config, snapshot, false, Number(observed) - 1)).toMatchObject({ status: "future", price: null });
});

it("keeps the confirmed observation visible before the feed has a usable TWAP", () => {
  for (const status of ["warming", "stale", "thin", "paused"] as const) {
    const reading = { ...snapshot.reading, status, twap: null, nativeReading: undefined };
    expect(collateralReading(config, { ...snapshot, reading }, false, now)).toMatchObject({ status, reading, price: null });
  }
});

it("refuses cross-network readings, different price units and unverified observations", () => {
  const proof = snapshot.reading.nativeReading!;
  for (const other of [
    { ...snapshot, network: "preview" as const },
    { ...snapshot, identity: { ...snapshot.identity, tokenName: "00" } },
    { ...snapshot, identity: { ...snapshot.identity, address: "other" } },
    { ...snapshot, deployment: { ...deployment, baseDecimals: 6 } },
    { ...snapshot, deployment: { ...deployment, baseSymbol: "tUSDM" } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, base: quote } } },
    { ...snapshot, reading: { ...snapshot.reading, asOfMs: observed + BigInt(deployment.maxStalenessMs) + 1n } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, effectiveWindowMs: 1n } } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, depth: 0n } } },
    { ...snapshot, reading: { ...snapshot.reading, observations: 1n, nativeReading: { ...proof, confirmations: 1n } } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: undefined } },
  ]) expect(collateralReading(config, other, false, now)).toMatchObject({ status: "unavailable", price: null, reading: undefined });
});

it("keeps USDCx Preprod activity separate from the mainnet pool", () => {
  expect(selectedFeed("?pair=usdcx-ada-v2")).toEqual({ native: "usdcx-ada-v2" });
  expect(selectedFeed("?pair=usdcx-ada")?.pool?.baseSymbol).toBe("USDCx");
  expect(selectedFeed("?pair=usdcx-ada&pair=usdcx-ada-v2")).toBeUndefined();
  expect(selectedFeed("?pair=constructor")).toBeUndefined();
});

it("uses the confirmed quote reserve and current settings for a native pool", () => {
  const feed = { ...deployment, source: { ...deployment.source, ...PREPROD_MINSWAP_V2, lpName: "aa" } };
  expect(poolLiquidity(feed, { ...snapshot.reading, minDepth: 10 })).toEqual([
    { protocol: "minswap-v2", lovelace: 15n, minimum: 10 },
  ]);
  expect(poolLiquidity(feed, snapshot.reading)[0].minimum).toBeUndefined();
  const unknown = { ...feed, source: { ...feed.source, authPolicy: "0".repeat(56) } };
  expect(poolLiquidity(unknown, snapshot.reading)[0].protocol).toBeNull();
  for (const minDepth of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...snapshot, reading: { ...snapshot.reading, minDepth } };
    expect(collateralReading(config, invalid, false, now).reading).toBeUndefined();
  }
});

it("keeps each suspended pool's reserves and the higher of its own and the settings minimum", () => {
  const primary = { protocol: "minswap-v2" as const, minDepth: 10, maxIdleMs: 600_000, minChangeBps: 1 };
  const secondary = { ...primary, protocol: "sundae-v3" as const, minDepth: 30, source: deployment.source, poolAddress: "addr_test_secondary" };
  const feed = { ...deployment, aggregation: { primary, additional: [secondary], quorum: 2, maxSpreadBps: 100 } };
  const pool = { status: "thin" as const, price: 13n, tokens: 20n, changedAfter: 0n };
  const reading: FeedSnapshot["reading"] = { ...snapshot.reading, status: "suspended", depth: 0n, minDepth: 20,
    twap: null, price: 0n, pendingPrice: 0n, observations: 0n, nativeReading: undefined, spot: null,
    sources: [{ ...pool, protocol: primary.protocol, lovelace: 15n }, { ...pool, protocol: secondary.protocol, lovelace: 25n }] };
  expect(poolLiquidity(feed, reading)).toEqual([
    { protocol: "minswap-v2", lovelace: 15n, minimum: 20 },
    { protocol: "sundae-v3", lovelace: 25n, minimum: 30 },
  ]);
});

it("pins activity rules and withholds collateral prices during suspension", () => {
  const primary = { protocol: "minswap-v2" as const, minDepth: 1, maxIdleMs: 600_000, minChangeBps: 1 };
  const feed = { ...deployment, aggregation: { primary, additional: [], quorum: 1, maxSpreadBps: 100 } };
  const paused: FeedSnapshot = { ...snapshot, deployment: feed, reading: { ...snapshot.reading, status: "suspended",
    twap: null, depth: 0n, price: 0n, pendingPrice: 0n, observations: 0n, nativeReading: undefined, spot: null,
    sources: [{ protocol: primary.protocol, status: "inactive", price: 13n, tokens: 20n, lovelace: 15n, changedAfter: 0n }] } };
  expect(collateralReading({ ...config, feed }, paused, false, now)).toMatchObject({ status: "suspended", price: null });
  expect(collateralReading(config, paused, false, now).status).toBe("unavailable");
  expect(collateralReading({ ...config, feed }, { ...snapshot, deployment: feed }, false, now).status).toBe("unavailable");
});
