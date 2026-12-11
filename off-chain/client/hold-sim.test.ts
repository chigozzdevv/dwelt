import { expect, it } from "vitest";
import { illustration } from "./hold-sim";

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
