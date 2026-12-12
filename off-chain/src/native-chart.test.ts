import { expect, it, vi } from "vitest";

import { nativeChartCache } from "./native-chart.js";
import { NativeHistoryCheckpointChanged, type NativeFeedArchive, type NativeHistoryProvider } from "./native-history.js";

const identity: Parameters<typeof nativeChartCache>[0] = {
  network: "preprod", address: "test", policyId: "aa".repeat(28), tokenName: "bb".repeat(28),
  unit: "aa".repeat(28) + "bb".repeat(28), registrationSeed: { txHash: "cc".repeat(32), outputIndex: 0 },
  base: { policyId: "dd".repeat(28), tokenName: "01" }, quote: { policyId: "", tokenName: "" },
  windowMs: 1_800_000, maxStalenessMs: 360_000, warmup: 5, scale: "1000000000000",
};
type Cursor = Awaited<ReturnType<NativeFeedArchive["status"]>>;
type Published = NonNullable<Cursor["latest"]>;
const tx = (index: number) => index.toString(16).padStart(64, "0");
const provider = {} as NativeHistoryProvider;

function published(index: number, gap = false): Published {
  const confirmed = 1_798_000_000_000 + index * 180_000;
  return {
    transaction: tx(index), output: `${tx(index)}#0`, ref: { txHash: tx(index), outputIndex: 0 },
    previousOutput: index > 1 ? `${tx(index - 1)}#0` : null, block: { height: index, hash: tx(index + 2_000) },
    confirmedAtMs: confirmed, observedAtMs: String(confirmed - 17_000), observationUpperMs: String(confirmed + 30_000),
    price: String(50_000_000_000n + BigInt(index)), samplePrice: String(51_000_000_000n + BigInt(index)),
    depth: "50000000000", cumulative: "0", confirmations: index === 1 || gap ? 0 : 6,
    twapAtConfirmation: index === 1 || gap ? null : "50000000000",
    effectiveWindowMs: index === 1 || gap ? null : "1830000", continuityReset: gap,
    freshnessGapBefore: gap ? { fromMs: String(confirmed - 200_000), toMs: String(confirmed) } : null,
    datumCbor: "d87980",
  };
}

function mockArchive() {
  let states: Published[] = [];
  const archive = {
    sync: vi.fn<NativeFeedArchive["sync"]>(),
    status: vi.fn(async (): Promise<Cursor> => {
      const latest = states.at(-1) ?? null;
      return { version: 1, source: "confirmed-native-feed", identity, stateCount: states.length,
        segmentCount: Math.ceil(states.length / 24), latest, checkpoint: latest?.block ?? null };
    }),
    tail: vi.fn(async (limit: number) => limit === 0 ? [] : states.slice(-limit)),
  };
  return { archive, put: (rows: Published[]) => { states = rows; } };
}

it("returns loading while a single background sync catches up and keeps warm-up gaps explicit", async () => {
  const { archive, put } = mockArchive();
  const first = published(1);
  const resumed = published(2, true);
  let finish!: () => void;
  const populate = new Promise<void>((resolve) => { finish = resolve; });
  archive.sync.mockImplementationOnce(async () => {
    put([first]);
    return { added: 1, more: true, safeHeight: 2 };
  }).mockImplementationOnce(async () => {
    await populate;
    put([first, resumed]);
    return { added: 1, more: false, safeHeight: 2 };
  });
  const open = vi.fn(async () => archive);
  const cache = nativeChartCache(identity, provider, open);
  expect(cache.read()).toMatchObject({ status: "loading", fetchedAtMs: null, points: [] });
  await vi.waitFor(() => expect(cache.read()).toMatchObject({
    status: "loading", points: [{ output: first.output, twapAtConfirmation: null }],
  }));
  expect(archive.sync).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledOnce();
  finish();
  await vi.waitFor(() => expect(cache.read()).toMatchObject({
    kind: "dwelt-native-history", policyId: identity.policyId, feedName: identity.tokenName, scale: identity.scale,
    status: "live", points: [
      { output: first.output, confirmedAtMs: String(first.confirmedAtMs), observedAtMs: first.observedAtMs,
        price: first.price, samplePrice: first.samplePrice, continuityReset: false, freshnessGapBefore: null },
      { output: resumed.output, reservesChanged: true, twapAtConfirmation: null, effectiveWindowMs: null, continuityReset: true,
        freshnessGapBefore: resumed.freshnessGapBefore },
    ],
  }));
  expect(archive.sync).toHaveBeenCalledTimes(2);
  expect(archive.tail.mock.calls.map(([limit]) => limit)).toEqual([1_440, 1]);
});

it("preserves verified history as stale and backs off after a rate limit", async () => {
  const { archive, put } = mockArchive();
  let time = 1_799_000_000_000;
  const first = published(1);
  const next = published(2);
  archive.sync.mockImplementationOnce(async () => {
    put([first]);
    return { added: 1, more: false, safeHeight: 1 };
  }).mockRejectedValueOnce({ status: 429 }).mockImplementationOnce(async () => {
    put([first, next]);
    return { added: 1, more: false, safeHeight: 2 };
  });
  const cache = nativeChartCache(identity, provider, async () => archive, () => time);
  cache.read();
  await vi.waitFor(() => expect(cache.read().status).toBe("live"));
  const original = cache.read();
  time += 30_000;
  await vi.waitFor(() => expect(cache.read().status).toBe("stale"));
  expect(cache.read()).toEqual({ ...original, status: "stale", retryAtMs: String(time + 60_000) });
  time += 59_999;
  cache.read();
  expect(archive.sync).toHaveBeenCalledTimes(2);
  time++;
  await vi.waitFor(() => expect(cache.read()).toMatchObject({
    status: "live", points: [{ output: first.output }, { output: next.output, twapAtConfirmation: next.twapAtConfirmation }],
  }));
  expect(archive.sync).toHaveBeenCalledTimes(3);
  expect(archive.tail.mock.calls.map(([limit]) => limit)).toEqual([1_440, 1]);
});

it("reports an empty verified archive separately from backfill and provider errors", async () => {
  const { archive } = mockArchive();
  archive.sync.mockResolvedValue({ added: 0, more: false, safeHeight: 1 });
  const cache = nativeChartCache(identity, provider, async () => archive);
  cache.read();
  await vi.waitFor(() => expect(cache.read()).toMatchObject({ status: "empty", points: [] }));
});

it("restores saved observations during an outage without claiming a successful refresh", async () => {
  const { archive, put } = mockArchive();
  const first = published(1);
  const next = published(2);
  let time = 1_799_000_000_000;
  put([first]);
  archive.sync.mockRejectedValueOnce({ code: "ETIMEDOUT" }).mockImplementationOnce(async () => {
    put([first, next]);
    return { added: 1, more: false, safeHeight: 2 };
  });
  const cache = nativeChartCache(identity, provider, async () => archive, () => time);
  await cache.restore();
  expect(archive.sync).not.toHaveBeenCalled();
  expect(cache.read()).toMatchObject({
    status: "loading", fetchedAtMs: null, points: [{ output: first.output }],
  });
  await vi.waitFor(() => expect(cache.read()).toMatchObject({
    status: "stale", fetchedAtMs: null, points: [{ output: first.output }],
  }));
  time += 30_000;
  await vi.waitFor(() => expect(cache.read()).toMatchObject({
    status: "live", fetchedAtMs: String(time), points: [{ output: first.output }, { output: next.output }],
  }));
  expect(archive.tail.mock.calls.map(([limit]) => limit)).toEqual([1_440, 1]);
});

it("retries the full archive sync with another source and removes points after a changed checkpoint", async () => {
  const { archive, put } = mockArchive();
  const alternate = {} as NativeHistoryProvider;
  const first = published(1);
  let time = 1_799_000_000_000;
  archive.sync.mockRejectedValueOnce(new Error("First indexer failed")).mockImplementationOnce(async () => {
    put([first]);
    return { added: 1, more: false, safeHeight: 1 };
  }).mockRejectedValue(new NativeHistoryCheckpointChanged("The checkpoint changed."));
  const cache = nativeChartCache(identity, sync => sync(provider).catch(() => sync(alternate)),
    async () => archive, () => time);
  await vi.waitFor(() => expect(cache.read()).toMatchObject({ status: "live", points: [{ output: first.output }] }));
  expect(archive.sync.mock.calls.map(([source]) => source)).toEqual([provider, alternate]);
  time += 30_000;
  await vi.waitFor(() => expect(cache.read()).toMatchObject({ status: "loading", points: [], fetchedAtMs: null }));
});

it("follows a read-only worker archive, flags lag and never writes to it", async () => {
  const { archive, put } = mockArchive();
  const first = published(1);
  let time = first.confirmedAtMs;
  put([first]);
  const cache = nativeChartCache(identity, null, async () => archive, () => time);
  await vi.waitFor(() => expect(cache.read().status).toBe("live"));
  time += 2 * identity.maxStalenessMs + 1;
  await vi.waitFor(() => expect(cache.read().status).toBe("stale"));
  const next = published(2);
  time += 30_000;
  put([first, next]);
  await vi.waitFor(() => expect(cache.read().status).toBe("live"));
  expect(cache.read().points.at(-1)?.output).toBe(next.output);
  expect(archive.sync).not.toHaveBeenCalled();
  cache.close();
});

it("caps the response to the newest 1,440 confirmed points in chronological order", async () => {
  const { archive, put } = mockArchive();
  put(Array.from({ length: 1_445 }, (_, position) => published(position + 1)));
  archive.sync.mockResolvedValue({ added: 0, more: false, safeHeight: 1_445 });
  const cache = nativeChartCache(identity, provider, async () => archive);
  await vi.waitFor(() => expect(cache.read().status).toBe("live"));
  const { points } = cache.read();
  expect(points).toHaveLength(1_440);
  expect(points[0].output).toBe(`${tx(6)}#0`);
  expect(points.at(-1)?.output).toBe(`${tx(1_445)}#0`);
  expect(archive.tail.mock.calls.map(([limit]) => limit)).toEqual([1_440]);
});

it("does not count a confirmed-price adjustment as a reserve change", async () => {
  const { archive, put } = mockArchive();
  const first = published(1);
  put([first, { ...published(2), samplePrice: first.samplePrice }, { ...published(3), samplePrice: first.samplePrice, depth: "40000000000" }]);
  const cache = nativeChartCache(identity, null, async () => archive);
  await cache.restore();
  expect(cache.read().points.map(p => p.reservesChanged)).toEqual([undefined, false, true]);
  cache.close();
});
