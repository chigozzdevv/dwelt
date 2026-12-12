import { expect, it, vi } from "vitest";
import { feedPrice } from "./feed-requests";
import { collateralReading, type DemoConfig, type FeedSnapshot } from "./native-feed";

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
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, base: quote } } },
    { ...snapshot, reading: { ...snapshot.reading, asOfMs: observed + BigInt(deployment.maxStalenessMs) + 1n } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, effectiveWindowMs: 1n } } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: { ...proof, depth: 0n } } },
    { ...snapshot, reading: { ...snapshot.reading, observations: 1n, nativeReading: { ...proof, confirmations: 1n } } },
    { ...snapshot, reading: { ...snapshot.reading, nativeReading: undefined } },
  ]) expect(collateralReading(config, other, false, now)).toMatchObject({ status: "unavailable", price: null, reading: undefined });
});
