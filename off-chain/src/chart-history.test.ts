import { mConStr0, scriptAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { expect, it, vi } from "vitest";
import { dweltHistoryCache } from "./chart-history.js";
import { fxReportData } from "./fx.js";
import type { MarketInput } from "./ledger.js";
import type { DirectMarketDeployment } from "./oracle.js";
import { ADA } from "./pool.js";

const policyId = "ee".repeat(28);
const feed = {
  address: serializeAddressObj(scriptAddress(policyId), 0), policyId, tokenName: "4144", stableAsset: ADA, maxAgeMs: 120_000,
};
const deployment: DirectMarketDeployment = {
  kind: "direct", network: "preprod", baseSymbol: "ADA", baseDecimals: 6, feed,
  usd: { maxLeverage: 10, maintenanceBps: 500, outageMs: 900_000 },
};
const byteHex = (text: string) => Buffer.from(text).toString("hex");
const hash = (n: number) => n.toString(16).padStart(64, "0");
const time = 1_796_980_000;

function report(index: number, offset: number) {
  const blockTime = time + offset;
  const observedAtMs = BigInt(blockTime) * 1_000n - 20_000n;
  const datum = { stableUsdMicros: 125_000n + BigInt(index), observedAtMs, expiresAtMs: observedAtMs + 120_000n };
  const evidence = ["coinbase", "kraken"].map(venue =>
    mConStr0([byteHex(venue), byteHex("ADA/USD"), byteHex(String(index)), observedAtMs, datum.stableUsdMicros]));
  const tx = { hash: hash(index), block_height: 100 + offset, block_time: blockTime, valid_contract: true };
  return { tx, output: {
    input: { txHash: tx.hash, outputIndex: 1 },
    output: {
      address: feed.address, amount: [
        { unit: "lovelace", quantity: "4000000" }, { unit: feed.policyId + feed.tokenName, quantity: "1" },
      ],
      plutusData: serializeData(fxReportData(datum, evidence), "Mesh"),
    },
  } satisfies UTxO };
}

function indexer(initial = [report(2, 50), report(1, 10)]) {
  let reports = initial;
  const fetchUTxOs = vi.fn(async (tx: string) => [reports.find(entry => entry.tx.hash === tx)!.output]);
  const get = vi.fn(async (path: string) => {
    if (path === "blocks/latest") return { time: time + 100, slot: 250 };
    if (path.startsWith("assets/")) return reports.map(({ tx }) => ({ ...tx, tx_hash: tx.hash }));
    return reports.find(entry => path === `txs/${entry.tx.hash}`)!.tx;
  });
  const provider = { get, fetchUTxOs, fetchAddressUTxOs: vi.fn(async () => [reports[0].output]) };
  return {
    provider: provider as unknown as MarketInput["provider"],
    get, fetchUTxOs, update(next: typeof initial) { reports = next; },
  };
}

it("uses confirmed on-chain report timestamps, collapses simultaneous requests, and reuses validated outputs", async () => {
  const chain = indexer();
  let now = 1_000;
  const read = dweltHistoryCache(async () => ({ network: "preprod", deployment, provider: chain.provider }),
    "preprod", () => now, async () => undefined);
  const pending = read();
  expect(read()).toBe(pending);
  expect(await pending).toMatchObject({ kind: "dwelt-published-history", network: "preprod", policyId, stale: false, reports: [
    { output: `${hash(1)}#1`, observedAtMs: (time - 10) * 1_000, confirmedAtMs: (time + 10) * 1_000, usdMicros: 125_001 },
    { output: `${hash(2)}#1`, confirmedAtMs: (time + 50) * 1_000, expiresAtMs: (time + 150) * 1_000, usdMicros: 125_002 },
  ] });
  now += 16_000;
  await read();
  expect(chain.fetchUTxOs).toHaveBeenCalledTimes(2);
  expect(chain.get.mock.calls.filter(([path]) => path.startsWith("assets/"))).toHaveLength(2);
});

it("drops an orphaned report and fails closed when the replacement transaction is invalid", async () => {
  const earlier = report(1, 10);
  const chain = indexer([report(2, 50), earlier]);
  let now = 1_000;
  const read = dweltHistoryCache(async () => ({ network: "preprod", deployment, provider: chain.provider }),
    "preprod", () => now, async () => undefined);
  await read();
  const invalid = report(3, 52);
  invalid.tx.valid_contract = false;
  chain.update([invalid, earlier]);
  now += 16_000;
  await expect(read()).rejects.toThrow(/not a confirmed valid Dwelt publication/);
  chain.update([report(4, 55), earlier]);
  now += 16_000;
  const canonical = await read();
  expect(canonical.reports.map(value => value.output)).toEqual([`${hash(1)}#1`, `${hash(4)}#1`]);
});

it("preserves an authenticated confirmation with the market's narrower expiry", async () => {
  const chain = indexer();
  const narrower = { ...deployment, feed: { ...feed, maxAgeMs: 10_000 } };
  const read = dweltHistoryCache(async () => ({ network: "preprod", deployment: narrower, provider: chain.provider }),
    "preprod", () => 1_000, async () => undefined);
  const snapshot = await read();
  expect(snapshot.reports[1]).toMatchObject({
    output: `${hash(2)}#1`, observedAtMs: (time + 30) * 1_000,
    expiresAtMs: (time + 40) * 1_000, confirmedAtMs: (time + 50) * 1_000,
  });
});
