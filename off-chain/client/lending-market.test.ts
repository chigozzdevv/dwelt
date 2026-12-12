import { expect, it } from "vitest";
import { maximumDebt, quoteBorrow } from "../src/lending.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { borrowExample, collateralForDebt } from "./lending-market";
import { ada, amount } from "./market";

it.each([11_766_767_200n, PRICE_SCALE, 12n * PRICE_SCALE])("quotes the exact collateral boundary at price %s", price => {
  const requested = 80_000_000n;
  const minimum = collateralForDebt(requested, price);
  expect(maximumDebt(minimum, price)).toBeGreaterThanOrEqual(requested);
  expect(maximumDebt(minimum - 1n, price)).toBeLessThan(requested);
});

it("prices the 80 ADA example using the current TWAP and raw collateral units", () => {
  const price = 11_766_767_200n;
  const sample = borrowExample(price, 120_000_000n, 0)!;
  expect(sample).toEqual({ qty: "14,000,000,000", debtInput: "80" });
  const collateral = amount(sample.qty, 0)!;
  const debt = ada(sample.debtInput)!;
  expect(maximumDebt(collateral, price)).toBeGreaterThan(debt);
  expect(quoteBorrow(debt).received).toBe(79_600_000n);
  expect(borrowExample(price * 2n, 120_000_000n, 0)?.qty).toBe("6,800,000,000");
});

it("scales down for limited liquidity and respects the token's decimal places", () => {
  const sample = borrowExample(PRICE_SCALE * 3n, 10_000_000n, 6)!;
  expect(sample).toEqual({ qty: "3.4", debtInput: "5" });
  expect(amount(sample.qty, 6)).toBe(3_400_000n);
});

it("withholds examples without a fresh price, available pool cash or positive proceeds", () => {
  expect(borrowExample(null, 120_000_000n, 0)).toBeNull();
  expect(borrowExample(0n, 120_000_000n, 0)).toBeNull();
  expect(borrowExample(PRICE_SCALE, undefined, 0)).toBeNull();
  expect(borrowExample(PRICE_SCALE, 0n, 0)).toBeNull();
  expect(borrowExample(PRICE_SCALE, 2n, 0)).toBeNull();
});
