import { expect, it } from "vitest";
import { maximumDebt, quoteBorrow } from "../src/lending.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { borrowCapacity, borrowExample, borrowPortion, collateralForDebt, marketScope, marketState } from "./lending-market";
import { ada, amount } from "./market";
import type { DemoConfig } from "./native-feed";

const seed = { txHash: "a".repeat(64), outputIndex: 0 };
const policyId = "b".repeat(56);
const feed = {
  network: "preprod", feedVersion: "native" as const, feedName: "c".repeat(56),
  poolAddress: "addr_test_pool", baseSymbol: "tMIN", baseDecimals: 0, quoteDecimals: 6,
  settings: { seedUtxo: seed, authKeyHash: policyId, applyDelay: 0 },
  source: { poolScriptHash: policyId, authPolicy: policyId, authName: "4d", lpName: null,
    base: { policyId, tokenName: "4d494e" }, quote: { policyId: "", tokenName: "" } },
  windowMs: 1_800_000, maxStalenessMs: 360_000, warmup: 5,
};
const deployment = { kind: "lending" as const, network: "preprod", seed, feed };
const identity = { policyId, address: "addr_test_oracle", feedName: feed.feedName };
const config: DemoConfig = { network: "preprod", kind: "blockfrost", connected: true, nativeIdentity: identity, feed, deployment };
const scope = marketScope(config, null, 0);
const utxo = { input: seed, output: { address: "addr_test_lending", amount: [] } };
const pool = { cash: 80n, shares: 100n, debt: 20n, nextId: 2n, utxo };
const loans = [{ id: 0n, borrower: policyId, debt: 20n, collateral: 60n, utxo }];
const receipts = [{ id: 1n, lender: policyId, shares: 100n, utxo }];
const loaded = { scope, snapshot: { pool, loans, receipts }, verified: true };

it("quotes the lesser of collateral capacity and pool cash, before fees", () => {
  const collateral = 200_000_000n;
  expect(borrowCapacity(collateral, PRICE_SCALE, 200_000_000n))
    .toEqual({ maximum: 120_000_000n, poolLimited: false, quote: null });
  const available = borrowCapacity(collateral, PRICE_SCALE, 100_000_000n, 100_000_000n);
  expect(available).toEqual({ maximum: 100_000_000n, poolLimited: true, quote: { fee: 500_000n, received: 99_500_000n } });
});

it("drops the payout if the chosen amount stops fitting either limit", () => {
  expect(borrowCapacity(100n, PRICE_SCALE, 70n, 60n)?.quote?.received).toBe(59n);
  expect(borrowCapacity(99n, PRICE_SCALE, 70n, 60n)?.quote).toBeNull();
  expect(borrowCapacity(100n, PRICE_SCALE, 59n, 60n)?.quote).toBeNull();
  expect(borrowCapacity(100n, PRICE_SCALE, 70n, 1n)?.quote).toBeNull();
});

it("distinguishes missing inputs from zero spendable cash and fee-only principal", () => {
  expect(borrowCapacity(10n, null, 9n)).toBeNull();
  expect(borrowCapacity(10n, PRICE_SCALE, undefined)).toBeNull();
  expect(borrowCapacity(10n, PRICE_SCALE, 0n)?.maximum).toBe(0n);
  expect(borrowCapacity(10n, PRICE_SCALE, 1n)?.maximum).toBe(0n);
  expect(borrowCapacity(2n, PRICE_SCALE, 99n)?.maximum).toBe(0n);
  expect(borrowCapacity(10n, PRICE_SCALE, 2n)?.maximum).toBe(2n);
});

it("rounds presets down to lovelace without rounding the TWAP or losing the exact maximum", () => {
  const quote = borrowCapacity(14_000_000_000n, 11_766_767_200n, 120_000_000n)!;
  expect(quote.maximum).toBe(98_840_844n);
  expect(borrowPortion(11n, 25)).toBe(2n);
  expect(borrowPortion(11n, 50)).toBe(5n);
  expect(borrowPortion(11n, 75)).toBe(8n);
  expect(borrowPortion(quote.maximum, 100)).toBe(quote.maximum);
  expect(borrowPortion(5n, 25)).toBeNull();
});

it("keeps the whole last snapshot for display while a refresh fails or the same market reconnects", () => {
  expect(marketState(loaded, scope).pool).toBe(pool);
  for (const state of [
    marketState({ ...loaded, poolError: "Retrying" }, scope),
    marketState(loaded, scope, "Configuration unavailable"),
    marketState(loaded, marketScope(config, null, 1)),
    marketState(loaded, marketScope({ ...config, connected: false }, null, 0)),
    marketState({ ...loaded, verified: false }, scope),
  ]) expect(state).toMatchObject({ pool: undefined, lastPool: pool, loans, receipts });
});

it("never reuses balances or positions across a market, network or feed identity change", () => {
  const balances = { key: policyId, keys: [policyId], lovelace: 80n, collateral: 2n };
  for (const next of [
    { ...config, network: "preview" as const },
    { ...config, nativeIdentity: { ...identity, policyId: "d".repeat(56) } },
    { ...config, deployment: { ...deployment, seed: { ...seed, outputIndex: 1 } } },
    { ...config, deployment: null },
    undefined,
  ]) expect(marketState({ ...loaded, balances }, marketScope(next, null, 0))).toMatchObject({
    pool: undefined, lastPool: undefined, loans: undefined, receipts: undefined, balances: undefined,
  });
});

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
