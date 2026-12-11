import { customNetwork, mConStr0, scriptAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { expect, it, vi } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { fxReportData } from "./fx.js";
import { type MarketInput } from "./ledger.js";
import { DweltOracle, type MarketDeployment } from "./oracle.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";

const now = 1_800_000_000_000n;
const poolHash = "aa".repeat(32);
const feedHash = "bb".repeat(32);
const fxHash = "cc".repeat(32);
const poolPolicy = "12".repeat(28);
const fxPolicy = "34".repeat(28);
const poolAddress = serializeAddressObj(scriptAddress(poolPolicy), 0);
const fxAddress = serializeAddressObj(scriptAddress(fxPolicy), 0);
const quote = { policyId: poolPolicy, tokenName: "54" };
const market: MarketDeployment = {
  settings: { seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 }, authKeyHash: "56".repeat(28), applyDelay: 0 },
  source: { poolScriptHash: poolPolicy, authPolicy: poolPolicy, authName: "4d", lpName: null, base: ADA, quote },
  poolAddress, feedName: "ff".repeat(28), windowMs: 16_000, maxStalenessMs: 40_000, warmup: 2,
  baseDecimals: 6, baseSymbol: "ADA",
  usd: { maxLeverage: 10, maintenanceBps: 500, outageMs: 100_000,
    fx: { address: fxAddress, policyId: fxPolicy, tokenName: "46", stableAsset: quote, maxAgeMs: 60_000 } },
};

function proofFixture(reserve = 600_000n) {
  const spot = 600_000_000_000n;
  const pool: UTxO = {
    input: { txHash: poolHash, outputIndex: 2 }, output: {
      address: poolAddress,
      amount: [{ unit: "lovelace", quantity: "1000000" }, { unit: poolPolicy + "4d", quantity: "1" },
        { unit: poolPolicy + quote.tokenName, quantity: reserve.toString() }],
      plutusData: serializeData(mConStr0([
        mConStr0([]), assetData(ADA), assetData(quote), 1, 1_000_000, reserve, 30, 30, mConStr0([]), mConStr0([]),
      ]), "Mesh"),
    },
  };
  const feedDatum = serializeData(mConStr0([
    mConStr0([assetData(ADA), assetData(quote), spot, now - 5_000n, now + 5_000n, 2n,
      spot * 15_000n, spot, 600_000n, [mConStr0([now - 20_000n, 0n])]]),
    mConStr0([poolHash, 2]), now - 10_000n,
  ]), "Mesh");
  const fx: UTxO = { input: { txHash: fxHash, outputIndex: 0 }, output: {
    address: fxAddress, amount: [{ unit: "lovelace", quantity: "3000000" }, { unit: fxPolicy + "46", quantity: "1" }],
    plutusData: serializeData(fxReportData({ stableUsdMicros: 980_000n,
      observedAtMs: now - 2_000n, expiresAtMs: now + 80_000n }), "Mesh"),
  } };
  const fetchUTxOs = vi.fn(async (_txHash: string, _outputIndex: number) => [pool]);
  const provider = {
    fetchUTxOs,
    async fetchAddressUTxOs(address: string, unit: string) {
      if (address === fxAddress) return [fx];
      if (address !== oracle.address) throw new Error("Unexpected request for a current pool UTxO.");
      return [{ input: { txHash: feedHash, outputIndex: 1 }, output: {
        address, amount: [{ unit: "lovelace", quantity: "15000000" }, { unit, quantity: "1" }], plutusData: feedDatum,
      } }];
    },
    async get(path: string) {
      if (path === "blocks/latest") return { slot: 120, time: Number(now / 1_000n) };
      if (path === `txs/${poolHash}`) return { hash: poolHash, block_time: Number((now - 30_000n) / 1_000n) };
      throw new Error("Unexpected provider request.");
    },
  } as unknown as MarketInput["provider"];
  const oracle = new DweltOracle({ provider, network: customNetwork({ name: "devnet", systemStart: Number(now) - 120_000,
    slotLengthMs: 1_000, epochLength: 432_000 }), deployment: market });
  return { oracle, fetchUTxOs };
}

it.runIf(hasBundledBlueprint())("proves the exact tracked reserves and shares the settlement window and mark", async () => {
  const { oracle, fetchUTxOs } = proofFixture();
  const [proof, trade] = await Promise.all([oracle.priceProof(), oracle.tradingPrice()]);
  expect(fetchUTxOs).toHaveBeenCalledExactlyOnceWith(poolHash, 2);
  expect(proof.range).toEqual(trade.range);
  expect(proof.price).toBe(trade.price);
  expect(proof.scale).toBe(PRICE_SCALE);
  expect(proof.price).toBe(588_000_000_000n);
  expect(proof.pool).toMatchObject({ outRef: `${poolHash}#2`, confirmedAtMs: now - 30_000n,
    baseReserve: 1_000_000n, quoteReserve: 600_000n, spot: 600_000_000_000n });
  expect(proof.feed).toMatchObject({ outRef: `${feedHash}#1`, changedAfterMs: now - 10_000n, expiresAtMs: now + 30_000n });
  expect(proof.fx).toMatchObject({ outRef: `${fxHash}#0`, stableUsdMicros: 980_000n,
    reportedExpiresAtMs: now + 80_000n, expiresAtMs: now + 58_000n });
});

it.runIf(hasBundledBlueprint())("requires an archival output whose reserves match the tracked observation", async () => {
  const { oracle, fetchUTxOs } = proofFixture(610_000n);
  await expect(oracle.priceProof()).rejects.toThrow(/do not match the tracked observation/);
  fetchUTxOs.mockResolvedValueOnce([]);
  await expect(oracle.priceProof()).rejects.toThrow(/exact sampled pool output/);
});
