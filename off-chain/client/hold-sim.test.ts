import { expect, it } from "vitest";
import { illustration } from "./hold-sim";

it.each(["example", "spike"] as const)("filters the isolated spot spike in %s", mode => {
  const points = illustration(mode);
  const i = points.findIndex(sample => sample.spike);
  expect(points[i].spot).toBeGreaterThan(points[i - 1].spot);
  expect(points[i].confirmed).toBe(points[i - 1].confirmed);
  expect(points[i + 1].confirmed).toBe(points[i - 1].confirmed);
});

it("caps each two-minute change and averages only the preceding 30 minutes", () => {
  const points = illustration("sustain");
  for (let i = 15; i < points.length; i++) {
    const prior = points[i - 1];
    expect(Math.abs(points[i].confirmed / prior.confirmed - 1)).toBeLessThanOrEqual(.0100000001);
    const average = points.slice(i - 15, i).reduce((sum, point) => sum + point.confirmed, 0) / 15;
    expect(points[i].twap).toBeCloseTo(average, 10);
  }
});

it("can release after the full sustained move without rewriting earlier observations", () => {
  const before = illustration("sustain");
  const after = illustration("release", before.length);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.at(-1)!.confirmed).toBeLessThan(before.at(-1)!.confirmed);
});
