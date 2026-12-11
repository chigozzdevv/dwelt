import { serializeData, type UTxO } from "@meshsdk/core";
import { beforeEach, expect, it, vi } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { fxReportData } from "./fx.js";
import type { MarketInput } from "./ledger.js";
import { marketPublisherOracle, marketQuoteAdvances, PREPROD_ADA_ORACLE, readMarketQuote } from "./pool-publisher.js";
import { readSundaeAdaUsdcxPool, readNightAdaPool, SUNDAE_ADA_USDCX_POOL, type PoolReading } from "./pool-source.js";

vi.mock("./pool-source.js", async (load) => ({
  ...await load<typeof import("./pool-source.js")>(),
  readSundaeAdaUsdcxPool: vi.fn(),
  readNightAdaPool: vi.fn(),
}));

const now = 1_800_000_000_000;
const poolTime = BigInt(now) - 60_000n;
const start = poolTime - 900_000n;
const pool: PoolReading = {
  price: 600_000_000_000n,
  observedAtMs: poolTime, windowStartMs: start, windowEndMs: poolTime,
  observations: [
    { txHash: "11".repeat(32), outputIndex: 0, observedAtMs: start, baseReserve: 1_000_000_000n,
      quoteReserve: 500_000_000n, price: 500_000_000_000n },
    { txHash: "22".repeat(32), outputIndex: 1, observedAtMs: start + 450_000n, baseReserve: 1_000_000_000n,
      quoteReserve: 700_000_000n, price: 700_000_000_000n },
    { txHash: "33".repeat(32), outputIndex: 0, observedAtMs: poolTime, baseReserve: 1_000_000_000n,
      quoteReserve: 750_000_000n, price: 750_000_000_000n },
    { txHash: "44".repeat(32), outputIndex: 0, observedAtMs: poolTime + 1_000n, baseReserve: 1_000_000_000n,
      quoteReserve: 750_000_000n, price: 750_000_000_000n },
  ],
};
const adaPrice = {
  stableUsdMicros: 480_000n,
  observedAtMs: BigInt(now) - 20_000n,
  expiresAtMs: BigInt(now) + 100_000n,
};
const adaOutput: UTxO = {
  input: { txHash: "aa".repeat(32), outputIndex: 1 },
  output: {
    address: PREPROD_ADA_ORACLE.address,
    amount: [{ unit: "lovelace", quantity: "4000000" },
      { unit: PREPROD_ADA_ORACLE.policyId + PREPROD_ADA_ORACLE.tokenName, quantity: "1" }],
    plutusData: serializeData(fxReportData(adaPrice), "Mesh"),
  },
};
const fetchAddressUTxOs = vi.fn();
const provider = { fetchAddressUTxOs } as unknown as MarketInput["provider"];
const input = { provider, network: "preprod" as const };

beforeEach(() => {
  fetchAddressUTxOs.mockReset().mockResolvedValue([adaOutput]);
  vi.mocked(readSundaeAdaUsdcxPool).mockReset().mockResolvedValue(pool);
  vi.mocked(readNightAdaPool).mockReset().mockResolvedValue(pool);
});

it.runIf(hasBundledBlueprint())("applies pair-specific script parameters to independent singleton policies", () => {
  const seed = { network: "preprod", owner: "99".repeat(28), seed: { txHash: "11".repeat(32), outputIndex: 0 } };
  const night = marketPublisherOracle({ ...seed, pair: "NIGHT/ADA" }, "preprod");
  const usdcx = marketPublisherOracle({ ...seed, pair: "USDCx/USD" }, "preprod");
  expect(night).toMatchObject({ pair: "NIGHT/ADA", tokenName: "4d50", maxAgeMs: 600_000 });
  expect(usdcx).toMatchObject({ pair: "USDCx/USD", tokenName: "4d50", maxAgeMs: 900_000 });
  expect(night.address).not.toBe(usdcx.address);
  expect(night.policyId).not.toBe(usdcx.policyId);
});

it("quotes NIGHT in ADA with the authenticated pool's last reserve-change time", async () => {
  const quote = await readMarketQuote(input, "NIGHT/ADA", { now: () => now });
  expect(quote.report).toEqual({
    price: 600_000_000_000n, observedAtMs: poolTime, expiresAtMs: poolTime + 600_000n,
  });
  expect(quote.evidence.pool.points).toHaveLength(3);
  expect(quote.evidence.ada).toBeUndefined();
  expect(fetchAddressUTxOs).not.toHaveBeenCalled();
});

it("divides pinned ADA/USD by the pool's USDCx per ADA and uses the earlier expiry", async () => {
  const quote = await readMarketQuote(input, "USDCx/USD", { now: () => now });
  expect(quote.report).toEqual({
    price: 800_000_000_000n, observedAtMs: adaPrice.observedAtMs, expiresAtMs: adaPrice.expiresAtMs,
  });
  expect(quote.evidence.ada).toMatchObject({ ...adaOutput.input, usdMicros: adaPrice.stableUsdMicros });
  expect(quote.evidence.pool.identity).toMatchObject({ policy: SUNDAE_ADA_USDCX_POOL.policyId, name: SUNDAE_ADA_USDCX_POOL.tokenName });
  expect(fetchAddressUTxOs).toHaveBeenCalledWith(PREPROD_ADA_ORACLE.address, PREPROD_ADA_ORACLE.policyId + "4144");
  expect(marketQuoteAdvances({ ...quote, utxo: adaOutput }, quote)).toBe(false);
  expect(marketQuoteAdvances({ ...quote, utxo: adaOutput }, { ...quote, evidence: {
    ...quote.evidence, pool: { ...quote.evidence.pool, observedAtMs: poolTime + 1_000n },
  } })).toBe(true);
});

it("rejects a pool price that disagrees with its independently integrated reserves", async () => {
  vi.mocked(readNightAdaPool).mockResolvedValue({ ...pool, price: pool.price + 1n });
  await expect(readMarketQuote(input, "NIGHT/ADA", { now: () => now })).rejects.toThrow(/time-weighted reserve evidence/);
});

it("rejects USDCx/USD evidence without time to confirm", async () => {
  await expect(readMarketQuote(input, "USDCx/USD", { now: () => now, minRemainingMs: 100_000 }))
    .rejects.toThrow(/too little time/);
});
