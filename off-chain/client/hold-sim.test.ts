import { expect, it } from "vitest";
import { maximumDebt } from "../src/lending.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { illustration, lendingExample, touchGesture } from "./hold-sim";

it.each(["example", "spike"] as const)("filters the isolated spot spike in %s", mode => {
  const points = illustration(mode);
  const i = points.findIndex(sample => sample.spike);
  expect(points[i].spot).toBeGreaterThan(points[i - 1].spot);
  expect(points[i].confirmed).toBe(points[i - 1].confirmed);
  expect(points[i + 1].confirmed).toBe(points[i - 1].confirmed);
});

it("waits for a second higher sample before moving the confirmed price", () => {
  const points = illustration("sustain");
  const i = points.findIndex(point => point.spot > 1.35);
  expect(points[i].confirmed).toBe(points[i - 1].confirmed);
  expect(points[i + 1].spot).toBeGreaterThan(points[i].spot);
  expect(points[i + 1].confirmed).toBeCloseTo(points[i].confirmed * 1.015, 10);
  expect(points.slice(i + 1).every(point => point.spot > points[i].spot)).toBe(true);
});

it.each(["example", "spike", "sustain", "release"] as const)("uses warmed medians and prior checkpoints in %s", mode => {
  const points = illustration(mode);
  expect(points[0].windowMinutes).toBe(30);
  expect(points[0].twap).not.toBe(points[0].confirmed);
  for (let i = 1; i < points.length; i++) {
    const prior = points[i - 1];
    const point = points[i];
    expect(point.minute - prior.minute).toBe(3);
    const target = [prior.confirmed, prior.spot, point.spot].sort((a, b) => a - b)[1];
    expect(point.confirmed).toBeCloseTo(Math.min(prior.confirmed * 1.015, Math.max(prior.confirmed * .985, target)), 10);
    const checkpoint = Math.floor((point.minute - 30) / 6) * 6;
    expect(point.windowMinutes).toBe(point.minute - checkpoint);
    if (checkpoint < 0) continue;
    const sum = points.slice(checkpoint / 3, i).reduce((sum, reading) => sum + reading.confirmed * 3, 0);
    expect(point.twap).toBeCloseTo(sum / point.windowMinutes, 10);
  }
});

it("preserves the history at every release and runs through recovery of the TWAP", () => {
  const before = illustration("sustain");
  for (let drop = 1; drop <= before.length; drop++) {
    const after = illustration("release", drop);
    expect(after.slice(0, drop)).toEqual(before.slice(0, drop));
    const end = after.at(-1)!;
    expect(end.spot).toBeLessThan(before.at(-1)!.spot);
    expect(end.confirmed).toBe(end.spot);
    expect(end.twap).toBeCloseTo(end.spot, 10);
  }
});

it("shows the spot-only approval and the Dwelt rejection for the same 80 ADA loan", () => {
  const points = illustration("spike");
  const spike = points.findIndex(point => point.spike);
  expect(lendingExample(points[spike].spot)).toEqual({ limit: 90, withinLimit: true });
  expect(points.filter(point => lendingExample(point.spot).withinLimit)).toEqual([points[spike]]);
  for (const point of points.slice(spike - 1, spike + 3)) {
    expect(lendingExample(point.twap).limit).toBeCloseTo(72);
  }
  expect(points.every(point => !lendingExample(point.twap).withinLimit)).toBe(true);
});

it("changes the borrowing limit only as the average catches up", () => {
  const points = illustration("sustain");
  const jump = points.find(point => point.spot > 1.35)!;
  expect(lendingExample(jump.twap).withinLimit).toBe(false);
  expect(lendingExample(points.at(-1)!.twap).withinLimit).toBe(true);
  expect(lendingExample(illustration("release", points.length).at(-1)!.twap).withinLimit).toBe(false);
});

it("matches the lending demo's debt limit for 100 example tokens", () => {
  for (const { twap } of illustration("example")) {
    const price = BigInt(Math.floor(twap * Number(PRICE_SCALE)));
    const limit = maximumDebt(100_000_000n, price);
    const example = lendingExample(twap);
    expect(Math.abs(example.limit * 1_000_000 - Number(limit))).toBeLessThan(1.001);
    expect(example.withinLimit).toBe(limit >= 80_000_000n);
  }
});

it("reserves vertical gestures for page scrolling and horizontal drags for seeking", () => {
  expect(touchGesture(3, -4)).toBe("tap");
  expect(touchGesture(2, 19)).toBe("scroll");
  expect(touchGesture(-11, -18)).toBe("scroll");
  expect(touchGesture(-18, 3)).toBe("seek");
  expect(touchGesture(20, -12)).toBe("seek");
});
