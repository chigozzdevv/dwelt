import { expect, it } from "vitest";
import { nativeLines, nativeSnapshot } from "./chart-data";
import { markText } from "./market";

const nativeIdentity = { policyId: "a".repeat(56), feedName: "b".repeat(56) };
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
  expect(() => nativeSnapshot({ ...payload, scale: "1000000" }, nativeIdentity)).toThrow(/history/);
  expect(() => nativeSnapshot(nativePayload([...payload.points].reverse()), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], observedAtMs: "130000" }]), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], twapAtConfirmation: "-1" }]), nativeIdentity)).toThrow(/observation/);
  expect(() => nativeSnapshot(nativePayload([{ ...payload.points[0], effectiveWindowMs: "1800000" }]), nativeIdentity)).toThrow(/observation/);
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
