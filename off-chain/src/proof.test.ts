import { customNetwork, mConStr0, mConStr2, scriptAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { expect, it, vi } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { DirectOracle } from "./direct-oracle.js";
import { fxReportData } from "./fx.js";
import { type MarketInput } from "./ledger.js";
import { DweltOracle, type DirectMarketDeployment, type MarketDeployment } from "./oracle.js";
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

function directFixture() {
  const deployment: DirectMarketDeployment = {
    kind: "direct", network: "devnet", baseSymbol: "ADA", baseDecimals: 6,
    feed: { address: fxAddress, policyId: fxPolicy, tokenName: "4144", stableAsset: ADA, maxAgeMs: 30_000 },
    usd: { maxLeverage: 10, maintenanceBps: 500, outageMs: 100_000 },
  };
  const report = { stableUsdMicros: 124_579n, observedAtMs: now - 2_000n, expiresAtMs: now + 80_000n };
  const output: UTxO = { input: { txHash: fxHash, outputIndex: 2 }, output: {
    address: fxAddress, amount: [{ unit: "lovelace", quantity: "4000000" }, { unit: fxPolicy + "4144", quantity: "1" }],
    plutusData: serializeData(fxReportData(report), "Mesh"),
  } };
  const tip = { time: Number(now / 1000n), slot: 120 };
  const fetchAddressUTxOs = vi.fn(async () => [output]);
  const provider = { fetchAddressUTxOs, get: async () => tip } as unknown as MarketInput["provider"];
  const network = customNetwork({ name: "devnet", systemStart: Number(now) - 120_000,
    slotLengthMs: 1000, epochLength: 432_000 });
  const oracle = new DirectOracle({ network, provider, deployment });
  return { oracle, deployment, output, report, provider, network, fetchAddressUTxOs, tip };
}

it("uses the direct ADA report and clips the entire trade interval to the consumer's maximum age", async () => {
  const { oracle, report, fetchAddressUTxOs } = directFixture();
  const [price, proof, reading] = await Promise.all([oracle.tradingPrice(), oracle.priceProof(), oracle.read()]);
  expect(price.price).toBe(124_579_000_000n);
  expect(proof.price).toBe(price.price);
  expect(proof.range).toEqual({ from: Number(now), until: Number(now + 28_000n) });
  expect(proof.feed).toMatchObject({ outRef: `${fxHash}#2`, observedAtMs: report.observedAtMs,
    reportedExpiresAtMs: report.expiresAtMs, expiresAtMs: now + 28_000n, evidenceStatus: "absent" });
  expect(reading).toMatchObject({ kind: "direct", status: "live", mark: proof.price, comparison: null });
  expect(fetchAddressUTxOs).toHaveBeenCalledWith(fxAddress, fxPolicy + "4144");
});

it("rejects a different market identity, a mismatched policy and an output without the AD singleton", async () => {
  const { oracle, deployment, provider, network, output } = directFixture();
  for (const change of [{ stableAsset: quote }, { policyId: poolPolicy }, { tokenName: "4658" }, { address: poolAddress }]) {
    expect(() => new DirectOracle({ provider, network, deployment: { ...deployment, feed: { ...deployment.feed, ...change } } }))
      .toThrow(/AD singleton/);
  }
  output.output.amount[1].unit = fxPolicy + "4658";
  await expect(oracle.priceProof()).rejects.toThrow(/singleton/);
});

it("retains expired report provenance and permits outage refunds only after effective expiry plus the delay", async () => {
  const { oracle, tip, fetchAddressUTxOs } = directFixture();
  tip.time += 127; tip.slot += 127;
  expect(await oracle.read()).toMatchObject({ mark: null, status: "expired", feed: { usdMicros: 124_579n } });
  await expect(oracle.outageProof()).rejects.toThrow(/not yet/);
  tip.time++; tip.slot++;
  expect((await oracle.outageProof()).range.from).toBe(Number(now + 128_000n));
  fetchAddressUTxOs.mockResolvedValue([]);
  expect(await oracle.read()).toMatchObject({ status: "missing", mark: null, feed: null });
  await expect(oracle.outageProof()).rejects.toThrow(/missing/);
});

it("requires six-decimal precision and a plain reference output for every directly consumable report", async () => {
  const { oracle, report, output } = directFixture();
  output.output.scriptHash = poolPolicy;
  await expect(oracle.tradingPrice()).rejects.toThrow(/reference script/);
  delete output.output.scriptHash;
  output.output.plutusData = serializeData(mConStr0([mConStr2([new Map([
    [0n, report.stableUsdMicros], [1n, report.observedAtMs], [2n, report.expiresAtMs],
  ])])]), "Mesh");
  await expect(oracle.priceProof()).rejects.toThrow(/precision/);
});

it("identifies when the reported venue trades reproduce the direct ADA mark", async () => {
  const { oracle, output, report } = directFixture();
  const bytes = (text: string) => Buffer.from(text).toString("hex");
  const evidence = ["coinbase", "kraken"].map((venue, index) => mConStr0([
    bytes(venue), bytes("ADA/USD"), bytes(String(index + 1)), report.observedAtMs, report.stableUsdMicros,
  ]));
  output.output.plutusData = serializeData(fxReportData(report, evidence), "Mesh");
  expect((await oracle.priceProof()).feed).toMatchObject({ evidenceStatus: "verified",
    observations: [{ venue: "coinbase", pair: "ADA/USD", tradeId: "1" }, { venue: "kraken", pair: "ADA/USD", tradeId: "2" }] });
  output.output.plutusData = serializeData(fxReportData({ ...report, stableUsdMicros: 1n }, evidence), "Mesh");
  expect((await oracle.priceProof()).feed).toMatchObject({ evidenceStatus: "invalid", observations: [] });
});

it("charts only archived AD singleton outputs at their original source times", async () => {
  const { deployment, output, network, report } = directFixture();
  const hashes = Array.from({ length: 40 }, (_, n) => (n + 1).toString(16).padStart(64, "0"));
  const fetchUTxOs = vi.fn(async (hash: string) => {
    const index = hashes.indexOf(hash);
    if (index === 0) throw new Error("Archived outputs unavailable");
    if (index > 3) return [output]; // The provider returned an unrelated transaction.
    const archived = { ...output.output, address: index === 3 ? poolAddress : fxAddress,
      plutusData: serializeData(fxReportData({ ...report, observedAtMs: now - BigInt(index * 1000) }), "Mesh") };
    return [{ input: { txHash: hash, outputIndex: 2 }, output: archived }];
  });
  const get = vi.fn(async () => hashes.map((tx_hash) => ({ tx_hash })));
  const oracle = new DirectOracle({ deployment, network, provider: {get, fetchUTxOs} as unknown as MarketInput["provider"] });
  expect(await oracle.history()).toEqual([
    { at: now - 2000n, value: 124_579_000_000n }, { at: now - 1000n, value: 124_579_000_000n },
  ]);
  expect(fetchUTxOs).toHaveBeenCalledTimes(36);
  expect(get).toHaveBeenCalledWith(`assets/${fxPolicy}4144/transactions?order=desc&count=36`);
});
