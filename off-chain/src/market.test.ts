import { expect, it } from "vitest";

import { applySample, initialFeed, readTwap } from "./oracle.js";
import { settlePosition, type Side } from "./market.js";
import { ADA, PRICE_SCALE } from "./pool.js";
import { FIXTURE_PARAMS } from "./settings.js";

const source = { base: { policyId: "01".repeat(28), tokenName: "4d" }, quote: ADA };
const initial = initialFeed(source, { price: PRICE_SCALE, depth: 1_000_000_000n }, { from: 0, until: 15_000 });
const next = { price: 2n * PRICE_SCALE, depth: 1_200_000_000n };

it("confirms consecutive observations and clamps price movement from the previous confirmed price", () => {
  const first = applySample(initial, next, { from: 16_000, until: 31_000 }, FIXTURE_PARAMS);
  expect(first.price).toBe(PRICE_SCALE);
  expect(first.pendingPrice).toBe(next.price);
  const second = applySample(first, next, { from: 32_000, until: 47_000 }, FIXTURE_PARAMS);
  expect(second.price).toBe(PRICE_SCALE + 16n * PRICE_SCALE / 60n);
  expect(second.cumulative).toBe(32_000n * PRICE_SCALE);
  const config = { windowMs: 16_000, maxStalenessMs: 40_000, warmup: 2 };
  expect(readTwap(second, config, 32_000n)).toBe(PRICE_SCALE);
  expect(readTwap(second, config, 32_000n, 73_000n)).toBeNull();
});

it("starts warm-up again after the prior checkpoint history expires", () => {
  const reset = applySample(initial, next, { from: 65_000, until: 80_000 }, FIXTURE_PARAMS);
  expect(reset).toEqual(initialFeed(source, next, { from: 65_000, until: 80_000 }));
});

it.each([
  ["long", 2n * PRICE_SCALE, 3n, 5n, 0n],
  ["short", 2n * PRICE_SCALE, -2n, 0n, 5n],
  ["long", PRICE_SCALE - 1n, 0n, 2n, 3n],
] as const)("settles a %s with bounded P&L", (side: Side, price, pnl, trader, lp) => {
  expect(settlePosition({ side, size: 10n, margin: 2n, reserve: 3n, entryPrice: PRICE_SCALE }, price))
    .toEqual({ pnl, trader, lp });
});
