import type { UTCTimestamp } from "lightweight-charts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { nativeGrid, nativeLines, nativeSnapshot, poolLines, relativeBps, seriesUpdate } from "./chart-data";
import { exactPrice, markText, priceExponent, priceUnit, roundedUnits } from "./market";
import { PriceChart } from "./price-chart";

const nativeIdentity = { network: "preprod" as const, policyId: "a".repeat(56), feedName: "b".repeat(56) };
const nativePoint = (confirmedAtMs: number, price: number, twap: number | null) => ({
  confirmedAtMs: String(confirmedAtMs), observedAtMs: String(confirmedAtMs - 10_000),
  price: String(BigInt(price) * 1_000_000_000n), samplePrice: String(BigInt(price + 1) * 1_000_000_000n),
  twapAtConfirmation: twap === null ? null : String(BigInt(twap) * 1_000_000_000n),
  effectiveWindowMs: twap === null ? null : "1800000", output: `${"c".repeat(64)}#${confirmedAtMs}`,
  continuityReset: false, freshnessGapBefore: null as { fromMs: string; toMs: string } | null,
});
const nativePayload = (points = [nativePoint(120_000, 100, null), nativePoint(180_000, 105, 102)]) => ({
  ...nativeIdentity, kind: "dwelt-native-history", network: "preprod", scale: "1000000000000", maxStalenessMs: "90000",
  status: "live", fetchedAtMs: "500000", points,
});

it("pins native history to the full feed identity and validates its units and observation order", () => {
  const payload = nativePayload();
  const snapshot = nativeSnapshot(payload, nativeIdentity);
  expect(snapshot.points[0]).toMatchObject({ confirmedAtMs: 120_000, observedAtMs: 110_000,
    price: 100_000_000_000n, twapAtConfirmation: null });
  expect(() => nativeSnapshot(payload, { ...nativeIdentity, feedName: "d".repeat(56) })).toThrow(/history/);
  expect(() => nativeSnapshot(payload, { ...nativeIdentity, network: "preview" })).toThrow(/history/);
  expect(() => nativeSnapshot({ ...payload, scale: "1000000" }, nativeIdentity)).toThrow(/history/);
  expect(() => nativeSnapshot(nativePayload([...payload.points].reverse()), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([payload.points[0], nativePoint(120_100, 101, null)]), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], observedAtMs: "130000" }]), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], twapAtConfirmation: "-1" }]), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], effectiveWindowMs: "1800000" }]), nativeIdentity)).toThrow(/observation/);
});

it("keeps the full archived quote while scaling tiny prices in the chart and summary", () => {
  const price = 11_769_812_962n;
  const row = { ...nativePoint(120_000, 100, 100), price: String(price), samplePrice: String(price), twapAtConfirmation: String(price) };
  const snapshot = nativeSnapshot(nativePayload([row]), nativeIdentity);
  const exponent = priceExponent(price, 0, 6);
  expect(exponent).toBe(-8);
  expect(priceUnit("tMIN", "ADA", exponent)).toBe("ADA per 100M tMIN");
  expect(priceUnit("tMIN", "ADA")).toBe("ADA per tMIN");
  expect(markText(price, 0, 6, exponent)).toBe("1.176981");
  expect(markText(11_769_848_025n, 0, 6, exponent)).toBe("1.176985");
  expect(markText(null, 0, 6, exponent)).toBe("—");
  const lines = nativeLines(snapshot.points, snapshot.maxStalenessMs, 0, 500_000, 6, undefined, exponent);
  expect(lines.samples[0].value).toBeCloseTo(1.1769812962, 10);
  expect(lines.twaps[0][0].value).toBe(lines.samples[0].value);
  expect(exactPrice(price, 0, 6, exponent)).toBe("1.1769812962");
  expect(exactPrice(price, 0, 6)).toBe("0.000000011769812962");
  expect(exactPrice(1n, 0, 18)).toBe("0.000000000000000000000000000001");
  expect(exactPrice(3n, 14, 0)).toBe("300");
  expect(priceExponent(275_000_000_000n, 6)).toBe(0);
});

it("chooses display units without rounding across a power of ten", () => {
  expect(priceExponent(10n ** 27n - 1n, 0, 18)).toBe(-4);
  expect(priceExponent(10n ** 27n, 0, 18)).toBe(0);
  expect(priceExponent(10n ** 18n, 6)).toBe(6);
  expect(priceUnit("BTC", "ADA", 6)).toBe("1M ADA per BTC");
});

it("rounds the displayed reserves and estimates without hiding small amounts", () => {
  expect(roundedUnits(403_742_012_433n, 6)).toBe("403,742.01");
  expect(roundedUnits(908_419_527n, 6)).toBe("908.42");
  expect(roundedUnits(-1_005_000n, 6)).toBe("−1.01");
  expect(roundedUnits(1n, 6)).toBe("0.000001");
  expect(roundedUnits(0n, 6)).toBe("0");
  expect(roundedUnits(99_999n, 0)).toBe("99,999");
});

it("uses one archived sample as the relative baseline for every series in the chosen range", () => {
  const snapshot = nativeSnapshot(nativePayload(), nativeIdentity);
  const selected = snapshot.points.slice(1);
  const reference = selected[0].samplePrice;
  const lines = nativeLines(selected, snapshot.maxStalenessMs, 0, 500_000, 6, reference);
  expect(lines.samples[0]).toEqual({ time: 180, value: 0 });
  expect(lines.confirmed[0][0].value).toBeCloseTo(-10_000 / 106);
  expect(lines.twaps[0][0].value).toBeCloseTo(-40_000 / 106);
  expect(relativeBps(10n ** 30n + 1n, 10n ** 30n)).toBeCloseTo(1e-26, 32);
});

it("adds axis whitespace only in empty intervals without rounding recorded sample timestamps", () => {
  expect(nativeGrid([120, 173, 243] as UTCTimestamp[])).toEqual([120, 173, 180, 210, 243]);
});

it("charts linked reserves at their actual pool times and breaks the average where it is unavailable", () => {
  const lines = poolLines([
    { timeMs: 120_000, spot: 100_000_000_000n, twap: null },
    { timeMs: 197_000, spot: 101_000_000_000n, twap: 100_000_000_000n },
    { timeMs: 2_700_000, spot: 102_000_000_000n, twap: null },
    { timeMs: 2_752_000, spot: 105_000_000_000n, twap: 103_000_000_000n },
  ], 6);
  expect(lines.samples).toEqual([
    { time: 120, value: 0.1 }, { time: 197, value: 0.101 },
    { time: 2700, value: 0.102 }, { time: 2752, value: 0.105 },
  ]);
  expect(lines.twaps).toEqual([[{ time: 197, value: 0.1 }], [{ time: 2752, value: 0.103 }]]);
});

it("uses the same units and relative baseline for pool spot and rolling average", () => {
  const points = [{ timeMs: 120_000, spot: 100_000_000_000n, twap: 98_000_000_000n }];
  const absolute = poolLines(points, 0, 6, undefined, -7);
  expect(absolute.samples[0].value).toBeCloseTo(1);
  expect(absolute.twaps[0][0].value).toBeCloseTo(0.98);
  expect(poolLines(points, 0, 6, points[0].spot)).toEqual({
    samples: [{ time: 120, value: 0 }], twaps: [[{ time: 120, value: -200 }]],
  });
  expect(poolLines([], 0)).toEqual({ samples: [], twaps: [] });
});

it("keeps the pool chart distinct from native oracle confirmations, including during failed refreshes", () => {
  const render = (failed: boolean) => renderToStaticMarkup(createElement(PriceChart, {
    pair: "MIN/ADA", baseDecimals: 6, windowMs: 1_800_000,
    poolHistory: { points: [{ timeMs: 120_000, spot: 100_000_000_000n, twap: null }], loading: false, failed, retry() {} },
  }));
  const chart = render(false);
  expect(chart).toContain("Pool spot");
  expect(chart).toContain("30m TWAP");
  expect(chart).toContain("Last pool update");
  expect(chart).not.toMatch(/Confirmed|Archived|warm-up|native feed/i);
  const delayed = render(true);
  expect(delayed).toContain("History updates delayed");
  expect(delayed).toContain("Retry");
});

it("only appends a new chart sample if the existing prices and time grid still match", () => {
  const first = { time: 120 as UTCTimestamp, value: 1.12 };
  const gap = { time: 150 as UTCTimestamp };
  const last = { time: 180 as UTCTimestamp, value: 1.13 };
  expect(seriesUpdate([first, gap], [{ ...first }, { ...gap }])).toBe("unchanged");
  expect(seriesUpdate([first, gap], [first, gap, last])).toBe("append");
  expect(seriesUpdate([first], [first, gap, last])).toBe("replace");
  expect(seriesUpdate([first], [{ ...first, value: 1.14 }, last])).toBe("replace");
  expect(seriesUpdate([first, gap], [first, { ...gap, value: 1.13 }, last])).toBe("replace");
  expect(seriesUpdate([first, gap], [gap, last])).toBe("replace");
  expect(seriesUpdate([first, last], [])).toBe("replace");
});

it("plots actual samples at confirmation and breaks TWAP across expiry, warm-up and resets", () => {
  const payload = nativePayload([
    nativePoint(120_000, 100, null), nativePoint(180_000, 105, 102),
    { ...nativePoint(300_000, 110, 108), freshnessGapBefore: { fromMs: "260000", toMs: "300000" } },
    { ...nativePoint(360_000, 109, null), continuityReset: true }, nativePoint(420_000, 107, 108),
  ]);
  const snapshot = nativeSnapshot(payload, nativeIdentity);
  const lines = nativeLines(snapshot.points, snapshot.maxStalenessMs, 6, 550_000);
  expect(lines.samples).toHaveLength(5);
  expect(lines.samples[0]).toEqual({ time: 120, value: 0.101 });
  expect(lines.confirmed).toEqual([
    [{ time: 120, value: 0.1 }, { time: 180, value: 0.105 }, { time: 260, value: 0.105 }],
    [{ time: 300, value: 0.11 }, { time: 360, value: 0.11 }],
    [{ time: 360, value: 0.109 }, { time: 420, value: 0.107 }],
  ]);
  expect(lines.twaps).toEqual([
    [{ time: 180, value: 0.102 }], [{ time: 300, value: 0.108 }], [{ time: 420, value: 0.108 }],
  ]);
});

it("keeps native token units, honours quote precision and stops at the last archived confirmation", () => {
  const snapshot = nativeSnapshot(nativePayload([nativePoint(120_000, 100, 100)]), nativeIdentity);
  const lines = nativeLines(snapshot.points, snapshot.maxStalenessMs, 0, 500_000);
  expect(lines.samples[0].value).toBeCloseTo(0.101 * 1e-6, 20);
  expect(lines.confirmed[0]).toEqual([{ time: 120, value: 0.1 * 1e-6 }]);
  expect(nativeLines(snapshot.points, snapshot.maxStalenessMs, 6, 500_000, 8).samples[0].value).toBeCloseTo(0.00101, 20);
  expect(markText(snapshot.points[0].price, 6, 8)).toBe("0.001");
});

it("breaks price tracks during suspension without plotting zeros", () => {
  const stop = { ...nativePoint(180_000, 0, null), samplePrice: "0", depth: "0", continuityReset: true };
  const resumed = { ...nativePoint(240_000, 101, null), continuityReset: true };
  const data = nativePayload([nativePoint(120_000, 100, 100), stop, resumed]);
  const { points } = nativeSnapshot(data, nativeIdentity);
  const lines = nativeLines(points, 90_000, 6, 250_000);
  expect(lines.confirmed).toHaveLength(2);
  expect(lines.samples.map(p => p.time)).toEqual([120, 240]);
  const malformed = { ...stop, depth: "10" };
  expect(() => nativeSnapshot(nativePayload([malformed]), nativeIdentity)).toThrow();
});
