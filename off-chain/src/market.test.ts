import { expect, it } from "vitest";

import { applySample, initialFeed, readNativePrice, readTwap } from "./oracle.js";
import { settlePosition, type Side } from "./market.js";
import { ADA, PRICE_SCALE } from "./pool.js";
import { anchorOk, costToMove } from "./pricing.js";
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

it("seeds the native TWAP after warm-up and keeps initial samples out of its window", () => {
  const params = { ...FIXTURE_PARAMS, warmup: 1, maxMoveBpsPerMin: 50 };
  const first = applySample(initial, next, { from: 16_000, until: 31_000 }, params, "native");
  expect(first).toMatchObject({ price: PRICE_SCALE, observations: 1n, checkpoints: [] });
  const second = applySample(first, next, { from: 32_000, until: 47_000 }, params, "native");
  expect(second).toMatchObject({
    price: 2n * PRICE_SCALE, observations: 2n,
    checkpoints: [{ time: 32_000n, cumulative: 32_000n * PRICE_SCALE }],
  });
  const config = { windowMs: 16_000, maxStalenessMs: 40_000, warmup: 1 };
  expect(readNativePrice(second, config, 47_999n)).toBeNull();
  expect(readNativePrice(second, config, 48_000n)).toEqual({
    ...source, twap: 2n * PRICE_SCALE, confirmed: 2n * PRICE_SCALE, depth: next.depth,
    asOfMs: 32_000n, confirmations: 2n, effectiveWindowMs: 16_000n,
  });
  expect(readNativePrice(second, config, 48_000n, 72_001n)).toBeNull();
});

it("clamps the first native post-warm-up move over the full elapsed time", () => {
  const params = { ...FIXTURE_PARAMS, maxMoveBpsPerMin: 50 };
  const warmed = applySample(initial, next, { from: 16_000, until: 31_000 }, params, "native");
  const confirmed = applySample(warmed, next, { from: 32_000, until: 47_000 }, params, "native");
  const falling = { price: PRICE_SCALE / 2n, depth: next.depth };
  const first = applySample(confirmed, falling, { from: 64_000, until: 79_000 }, params, "native");
  expect(first.price).toBe(confirmed.price);
  const second = applySample(first, falling, { from: 96_000, until: 111_000 }, params, "native");
  expect(second.price).toBe(confirmed.price - confirmed.price * 50n * 32_000n / 600_000_000n);
});

it("checks the anchor boundary and floors the conservative cost in quote atomic units", () => {
  const reading = { twap: PRICE_SCALE };
  expect(anchorOk(PRICE_SCALE * 105n / 100n, reading, 500)).toBe(true);
  expect(anchorOk(PRICE_SCALE * 105n / 100n + 1n, reading, 500)).toBe(false);
  expect(anchorOk(PRICE_SCALE * 95n / 100n, reading, 500)).toBe(true);
  expect(anchorOk(PRICE_SCALE * 95n / 100n - 1n, reading, 500)).toBe(false);
  expect(anchorOk(0n, reading, 10_000)).toBe(false);
  const depth = 500_000_000_000n;
  expect(costToMove(depth, 500)).toBe(296_875_000n);
  expect(costToMove(depth, 1_000)).toBe(1_125_000_000n);
  expect(() => costToMove(depth, 10_001)).toThrow(RangeError);
});

it.each([
  ["long", 2n * PRICE_SCALE, 3n, 5n, 0n],
  ["short", 2n * PRICE_SCALE, -2n, 0n, 5n],
  ["long", PRICE_SCALE - 1n, 0n, 2n, 3n],
] as const)("settles a %s with bounded P&L", (side: Side, price, pnl, trader, lp) => {
  expect(settlePosition({ side, size: 10n, margin: 2n, reserve: 3n, entryPrice: PRICE_SCALE }, price))
    .toEqual({ pnl, trader, lp });
});
