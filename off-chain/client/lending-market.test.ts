import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { maximumDebt, quoteBorrow } from "../src/lending.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import {
  borrowCapacity, borrowExample, borrowPortion, collateralForDebt, decodePool, marketScope, marketState, marketUrl,
  persistPending, previousPool, restorePending, type LendingView,
} from "./lending-market";
import { AmountField, BorrowTicket, CollateralPicker, SupplyTicket } from "./lending-ticket";
import { LoanList, MarketLoans } from "./loan-list";
import type { Session } from "./wallet";
import { selectedFeed } from "./feed-requests";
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

it("keeps lending actions disabled without repeating the wallet banner inside tickets and loans", () => {
  const walletError = "Wallet took too long to respond. Retrying…";
  const view: LendingView = {
    ...marketState({ ...loaded, walletError }, scope), config, feed, nativeIdentity: { ...identity, network: config.network },
    ownerKeys: new Set(), poolLoading: false, marketKey: scope.marketKey, status: "live", statusLabel: "Live", price: PRICE_SCALE,
    decimals: 0, token: "tMIN", pair: "", now: Date.now(), pendingDeployment: false, reading: undefined,
    error: undefined, configError: undefined, feedError: undefined,
  };
  const props = { view, session: { paymentKey: policyId } as Session, busy: false, submit: vi.fn(), connect: vi.fn() };
  const html = renderToStaticMarkup(createElement(BorrowTicket, { ...props, preview: false, children: null, onSelect: vi.fn() }))
    + renderToStaticMarkup(createElement(SupplyTicket, props)) + renderToStaticMarkup(createElement(LoanList, props));
  expect(html).not.toContain(walletError);
  expect(html).not.toContain("Reconnect");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Borrow ADA/);
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Supply ADA/);
  expect(html).not.toContain("No open loans.");
});

it("accepts only outputs for the selected network and lending pool and runs the ledger decoder", () => {
  const market = { deployment, poolUnit: policyId + "504f4f4c", decodeSnapshot: vi.fn(() => loaded.snapshot) };
  const response = { network: deployment.network, poolUnit: market.poolUnit, outputs: [utxo] };
  for (const change of [{ network: "preview" }, { poolUnit: "other" }, { outputs: null }]) {
    expect(() => decodePool(market, JSON.stringify({ ...response, ...change }))).toThrow("selected market");
  }
  expect(market.decodeSnapshot).not.toHaveBeenCalled();
  expect(decodePool(market, JSON.stringify(response))).toBe(loaded.snapshot);
  expect(market.decodeSnapshot).toHaveBeenCalledWith([utxo]);
});

it("restores recent balances for display only and ignores expired or mismatched entries", () => {
  const market = { deployment, poolUnit: policyId + "504f4f4c", decodeSnapshot: () => loaded.snapshot };
  const body = JSON.stringify({ network: deployment.network, poolUnit: market.poolUnit, outputs: [utxo] });
  const at = Date.now();
  const getItem = vi.fn(() => JSON.stringify({ at, body }));
  vi.stubGlobal("sessionStorage", { getItem });
  try {
    const snapshot = previousPool(market);
    expect(getItem).toHaveBeenCalledWith("dwelt:pool:preprod:" + market.poolUnit);
    expect(marketState({ scope, snapshot }, scope)).toMatchObject({ lastPool: pool, pool: undefined });
    expect(previousPool({ ...market, poolUnit: "other" })).toBeUndefined();
    for (const time of [at - 120_000, at + 60_000]) {
      getItem.mockReturnValueOnce(JSON.stringify({ at: time, body }));
      expect(previousPool(market)).toBeUndefined();
    }
  } finally { vi.unstubAllGlobals(); }
});

it("shows public loan evidence without a wallet and only reports health for a verified pool and price", () => {
  const view = { config, loans, pool, price: PRICE_SCALE, decimals: 0, token: "tMIN" };
  const live = renderToStaticMarkup(createElement(MarketLoans, { view }));
  expect(live).toContain(`https://preprod.cardanoscan.io/transaction/${seed.txHash}`);
  expect(live).toContain("33.33%");
  expect(live).toContain("2.25×");
  expect(live).not.toContain(loans[0].borrower);
  for (const unavailable of [{ price: null }, { pool: undefined }]) {
    const html = renderToStaticMarkup(createElement(MarketLoans, { view: { ...view, ...unavailable } }));
    expect(html).toContain("0.00002 ADA");
    expect(html).toContain("60 tMIN");
    expect(html).not.toMatch(/%|×/);
    expect(html.match(/<dd>—<\/dd>/g)).toHaveLength(2);
  }
  expect(renderToStaticMarkup(createElement(MarketLoans, { view: { ...view, loans: [] } }))).toBe("");
});

it("keeps the current section when changing collateral and restores the default market without a query", () => {
  for (const page of ["#borrow", "#preview", "#supply", "#markets"]) {
    const original = "https://example.test/demo" + page;
    const selected = marketUrl(original, "tusdm-ada");
    expect(selected.href).toBe("https://example.test/demo?pair=tusdm-ada" + page);
    expect(selectedFeed(selected.search)?.native).toBe("tusdm-ada");
    expect(marketUrl(selected.href, "").href).toBe(original);
  }
});

it("restores the market for pending transactions and keeps old tMIN records compatible", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: values.get.bind(values), setItem: values.set.bind(values), removeItem: values.delete.bind(values) });
  try {
    const tx = { hash: "a".repeat(64), until: 100, done: "Confirmed", network: "preprod", poolUnit: "b".repeat(64) } as const;
    persistPending({ ...tx, pair: "tusdm-ada" });
    expect(restorePending()).toEqual({ ...tx, pair: "tusdm-ada" });
    values.set("dwelt-lending-pending", JSON.stringify(tx));
    expect(restorePending()?.pair).toBe("");
    values.set("dwelt-lending-pending", JSON.stringify({ ...tx, pair: "usdm-ada" }));
    expect(restorePending()).toBeNull();
    persistPending(null);
    expect(values.size).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it("puts an accessible, lockable asset selector in the collateral input and keeps tUSDM precision", () => {
  const view = { pair: "tusdm-ada" as const, token: "tUSDM", config };
  const selector = createElement(CollateralPicker, { view, disabled: true, onSelect() {} });
  const form = renderToStaticMarkup(createElement(AmountField, {
    label: "Collateral", unit: view.token, value: "12.345678", decimals: 6, selector, change() {},
  }));
  expect(form).toContain('aria-label="Collateral asset"');
  expect(form).toContain('value="tusdm-ada" selected=""');
  expect(form).toContain('disabled=""');
  expect(form).toContain('aria-invalid="false"');
  const picker = renderToStaticMarkup(createElement(CollateralPicker, { view, disabled: false, pool: true, onSelect() {} }));
  expect(picker).toContain('aria-label="Collateral pool"');
  expect(picker).not.toContain("disabled");
  expect(amount("12.345678", 0)).toBeNull();
  expect(amount("12.3456789", 6)).toBeNull();
  expect(borrowCapacity(amount("12.345678", 6)!, 2n * PRICE_SCALE, 50_000_000n)?.maximum).toBe(14_814_813n);
});

it("fits the selected wallet balance above the asset picker and preserves the exact amount", () => {
  const field = (unit: string, decimals: number, max?: bigint) => renderToStaticMarkup(createElement(AmountField, {
    label: "Collateral", unit, decimals, max, selector: createElement("select"), value: "", change() {},
  }));
  const large = field("tMIN", 0, 83_878_828_891n);
  expect(large).toContain("83.88B");
  expect(large).toContain("Use max collateral. Wallet balance: 83,878,828,891 tMIN");
  expect(large.indexOf("asset-balance")).toBeLessThan(large.indexOf("<select"));
  expect(field("tUSDM", 6, 615_490_204n)).toContain("Wallet balance: 615.490204 tUSDM");
  const empty = field("tUSDM", 6, 0n);
  expect(empty).toContain("Wallet balance: 0 tUSDM");
  expect(empty).not.toContain("<button");
  expect(field("tMIN", 0)).not.toContain("asset-balance");
});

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
    { ...config, deployment: { ...deployment, feed: { ...feed, baseSymbol: "tUSDM", baseDecimals: 6 } } },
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
