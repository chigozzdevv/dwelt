import { mConStr0, mConStr2, serializeData, type Data, type UTxO } from "@meshsdk/core";
import { expect, it, vi } from "vitest";

import { decodeFxReport, fxReportData, fxReportStatus, verifyStableDecimals } from "./fx.js";
import { stablePriceToUsd } from "./pricing.js";

const report = { stableUsdMicros: 995_000n, observedAtMs: 1_000n, expiresAtMs: 2_000n };

it("round-trips the single-price Charli3-compatible inline datum", () => {
  expect(decodeFxReport(serializeData(fxReportData(report), "Mesh"))).toEqual(report);
  const noPrecision = mConStr0([mConStr2([new Map<Data, Data>([[0, 995_000], [1, 1_000], [2, 2_000]])])]);
  expect(decodeFxReport(serializeData(noPrecision, "Mesh"))).toEqual(report);
  const badPrecision = mConStr0([mConStr2([new Map<Data, Data>([[0, 995_000], [1, 1_000], [2, 2_000], [3, 5]])])]);
  expect(() => decodeFxReport(serializeData(badPrecision, "Mesh"))).toThrow(/precision/);
});

it("distinguishes expired point quotes from half-open transaction ranges", () => {
  expect(fxReportStatus(report, 1_000, 2_000n)).toBe("expired");
  expect(fxReportStatus(report, 1_000, 1_000n, 2_000n)).toBe("live");
  expect(fxReportStatus(report, 1_000, 1_000n, 2_001n)).toBe("expired");
  expect(fxReportStatus(report, 999, 1_000n, 2_000n)).toBe("stale");
  expect(fxReportStatus(report, 1_000, 999n, 2_000n)).toBe("future");
});

it("uses the stable/USD quote instead of assuming parity", () => {
  expect(stablePriceToUsd(600_000_000_000n, 980_000n)).toBe(588_000_000_000n);
});

const policyId = "11".repeat(28);
const stableAsset = { policyId, tokenName: "0014df10745553444d" };
const referenceUnit = policyId + "000643b0745553444d";
const unlabelledAsset = { policyId, tokenName: "745553444d" };
const decimalsKey = "646563696d616c73";

function referenceOutput(datum: Data): UTxO {
  return {
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: {
      address: "metadata-address",
      amount: [{ unit: referenceUnit, quantity: "1" }],
      plutusData: serializeData(datum, "Mesh"),
    },
  };
}

function metadataProvider(outputs: UTxO[] = [], asset: unknown = { asset: referenceUnit, quantity: "1" }) {
  return {
    get: vi.fn(async (_url: string) => asset),
    fetchAssetAddresses: vi.fn(async (_unit: string) => [{ address: "metadata-address", quantity: "1" }]),
    fetchAddressUTxOs: vi.fn(async (_address: string, _unit?: string) => outputs),
  };
}

it("reads six decimals from the exact CIP-68 reference in the deployed two-field layout", async () => {
  const provider = metadataProvider([referenceOutput(mConStr0([new Map<Data, Data>([[decimalsKey, 6]]), 1]))]);

  await expect(verifyStableDecimals(provider, stableAsset)).resolves.toBeUndefined();
  expect(provider.get).toHaveBeenCalledWith(`assets/${referenceUnit}`);
  expect(provider.fetchAssetAddresses).toHaveBeenCalledWith(referenceUnit);
  expect(provider.fetchAddressUTxOs).toHaveBeenCalledWith("metadata-address", referenceUnit);
});

it("reads the exact asset from a shared CIP-68 v4 metadata map", async () => {
  const assetMetadata = new Map<Data, Data>([
    ["745553444d", new Map<Data, Data>([[decimalsKey, 6]])],
    ["736f6d656f746865726173736574", new Map<Data, Data>([[decimalsKey, 0]])],
  ]);
  const nested = new Map<Data, Data>([["373231", new Map<Data, Data>([[policyId, assetMetadata]])]]);
  const provider = metadataProvider([referenceOutput(mConStr0([nested, 4, mConStr0([])]))]);

  await expect(verifyStableDecimals(provider, stableAsset)).resolves.toBeUndefined();
});

it("rejects a six-decimal CIP-68 declaration for a different asset", async () => {
  const assetMetadata = new Map<Data, Data>([
    ["736f6d656f746865726173736574", new Map<Data, Data>([[decimalsKey, 6]])],
  ]);
  const nested = new Map<Data, Data>([["373231", new Map<Data, Data>([[policyId, assetMetadata]])]]);
  const provider = metadataProvider([referenceOutput(mConStr0([nested, 4, mConStr0([])]))]);

  await expect(verifyStableDecimals(provider, stableAsset)).rejects.toThrow(/decimals/);
});

it("rejects non-singleton and non-inline CIP-68 metadata references", async () => {
  const output = referenceOutput(mConStr0([new Map<Data, Data>([[decimalsKey, 6]]), 1]));
  const multiple = metadataProvider([output], { asset: referenceUnit, quantity: "2" });
  const noDatum = metadataProvider([{ ...output, output: { ...output.output, plutusData: undefined } }]);

  await expect(verifyStableDecimals(multiple, stableAsset)).rejects.toThrow(/singleton/);
  await expect(verifyStableDecimals(noDatum, stableAsset)).rejects.toThrow(/inline metadata/);
});

it("requires the non-CIP-68 registry response to identify the exact unit and declare six decimals", async () => {
  const unit = unlabelledAsset.policyId + unlabelledAsset.tokenName;
  const registry = metadataProvider([], { asset: unit, metadata: { decimals: 6 } });
  const nameOnly = metadataProvider([], { asset: unit, metadata: { ticker: "USDM" } });
  const wrongUnit = metadataProvider([], { asset: referenceUnit, metadata: { decimals: 6 } });
  const wrongDecimals = metadataProvider([], { asset: unit, metadata: { decimals: 4 } });

  await expect(verifyStableDecimals(registry, unlabelledAsset)).resolves.toBeUndefined();
  expect(registry.get).toHaveBeenCalledWith(`assets/${unit}`);
  expect(registry.fetchAssetAddresses).not.toHaveBeenCalled();
  await expect(verifyStableDecimals(nameOnly, unlabelledAsset)).rejects.toThrow(/six decimals/);
  await expect(verifyStableDecimals(wrongUnit, unlabelledAsset)).rejects.toThrow(/six decimals/);
  await expect(verifyStableDecimals(wrongDecimals, unlabelledAsset)).rejects.toThrow(/six decimals/);
});
