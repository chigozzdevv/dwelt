import { expect, it } from "vitest";
import { dweltSnapshot, markCandles, reportCandles, reportLine } from "./chart-data";

const mark = (seconds: number, micros: number) => ({
  at: BigInt(seconds) * 1000n, value: BigInt(micros) * 1_000_000n,
});

it("uses distinct source times for OHLC and preserves empty minutes", () => {
  const first = mark(61, 125260);
  const bars = markCandles([mark(245, 125320), mark(97, 125310), first, mark(72, 125250),
    mark(80, 125370), first], 6, 60);
  expect(bars).toEqual([
    { time: 60, open: 0.125260, high: 0.125370, low: 0.125250, close: 0.125310, samples: 4 },
    { time: 120 }, { time: 180 },
    { time: 240, open: 0.125320, high: 0.125320, low: 0.125320, close: 0.125320, samples: 1 },
  ]);
});

it("bounds gaps after a long outage and skips invalid reports", () => {
  expect(markCandles([mark(1, 0)], 6, 15)).toEqual([]);
  const bars = markCandles([mark(15, 124000), mark(15_000_000, 125320)], 6, 15);
  expect(bars).toHaveLength(1440);
  expect(bars[0]).toEqual({ time: 15_000_000 - 1439 * 15 });
  expect(bars.at(-1)).toMatchObject({ time: 15_000_000, samples: 1 });
});

const publication = (confirmedAtMs: number, observedAtMs: number, expiresAtMs: number, usdMicros: number) => ({
  confirmedAtMs, observedAtMs, expiresAtMs, usdMicros, output: `${"b".repeat(64)}#0`,
});

it("accepts only timestamped Dwelt history for the selected market", () => {
  const policyId = "a".repeat(56);
  const first = publication(120_000, 110_000, 230_000, 125_000);
  const payload = { kind: "dwelt-published-history", network: "preprod", policyId, fetchedAtMs: 310_000,
    stale: false, reports: [first] };
  expect(dweltSnapshot(payload, policyId).reports).toEqual([first]);
  expect(() => dweltSnapshot({ ...payload, kind: "exchange-market-history" }, policyId)).toThrow(/history/i);
  expect(() => dweltSnapshot(payload, "b".repeat(56))).toThrow(/history/i);
  expect(() => dweltSnapshot({ ...payload, reports: [{ ...first, expiresAtMs: 109_000 }] }, policyId))
    .toThrow(/confirmed/i);
});

it("holds each Dwelt mark only until replacement or expiry", () => {
  const reports = [publication(120_000, 110_000, 230_000, 125_000),
    publication(180_000, 130_000, 250_000, 130_000), publication(360_000, 350_000, 470_000, 129_000)];
  expect(reportLine(reports, 450_000)).toEqual([
    { time: 120, value: 0.125 }, { time: 180, value: 0.13 }, { time: 250, value: 0.13, gap: true },
    { time: 360, value: 0.129 }, { time: 450, value: 0.129 },
  ]);
  expect(reportLine(reports, 500_000).at(-1)).toEqual({ time: 470, value: 0.129, gap: true });
});

it("stops the prior mark when its replacement is already stale on confirmation", () => {
  const reports = [publication(120_000, 110_000, 230_000, 125_000),
    publication(180_000, 130_000, 170_000, 130_000), publication(360_000, 350_000, 470_000, 129_000)];
  expect(reportLine(reports, 450_000)).toEqual([
    { time: 120, value: 0.125 }, { time: 180, value: 0.125, gap: true },
    { time: 360, value: 0.129 }, { time: 450, value: 0.129 },
  ]);
  expect(reportCandles(reports, 60).find(candle => candle.time === 180)).toEqual({ time: 180 });
});

it("aggregates confirmed marks without inventing candles or dropping same-block publications", () => {
  const reports = [publication(120_000, 90_000, 210_000, 125_000),
    publication(120_000, 100_000, 220_000, 129_000), publication(245_000, 230_000, 350_000, 128_000)];
  expect(reportCandles(reports, 60)).toEqual([
    { time: 120, open: 0.125, high: 0.129, low: 0.125, close: 0.129, samples: 2 },
    { time: 180 }, { time: 240, open: 0.128, high: 0.128, low: 0.128, close: 0.128, samples: 1 },
  ]);
});
