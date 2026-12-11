import { mConStr0, serializeData } from "@meshsdk/core";
import { expect, it } from "vitest";

import { fxReportData } from "./fx.js";
import type { MarketInput } from "./ledger.js";
import { adaPublisherOracle, buildMajorUsdPublication, majorUsdPublisherOracle, readAdaPublisherEvidence,
  readMajorUsdPublisherEvidence, type MajorUsdPublisher } from "./usd-publisher.js";
import { reportFromMajorUsdTrades, type MajorUsdTradeObservation } from "./usd-source.js";

const owner = "11".repeat(28);
const seed = { txHash: "22".repeat(32), outputIndex: 0 };
const preprod = { network: "preprod", owner, maxAgeMs: 120_000 } as const;
const btc = { ...preprod, pair: "BTC/USD", seed } as const;
const eth = { ...preprod, pair: "ETH/USD", seed: { ...seed, outputIndex: 1 } } as const;
const input: MarketInput = { network: "preprod", provider: {} as MarketInput["provider"] };

function quoteFor(pair: MajorUsdPublisher["pair"]) {
  const observations: MajorUsdTradeObservation[] = [
    { pair, venue: "bitstamp", tradeId: "1", observedAtMs: 1_800_000_000_000n, usdMicros: 48_001_000_000n },
    { pair, venue: "kraken", tradeId: "2", observedAtMs: 1_800_000_000_001n, usdMicros: 48_003_000_000n },
  ];
  return { observations, report: reportFromMajorUsdTrades(pair, observations) };
}

function readingFor(deployment: MajorUsdPublisher) {
  const { observations, report } = quoteFor(deployment.pair);
  const oracle = majorUsdPublisherOracle(deployment, "preprod", deployment.pair);
  const bytes = (value: string) => Buffer.from(value).toString("hex");
  const evidence = observations.map(trade => mConStr0([
    bytes(trade.venue), bytes(trade.pair), bytes(trade.tradeId), trade.observedAtMs, trade.usdMicros,
  ]));
  return { report, utxo: { input: seed, output: {
    address: oracle.address,
    amount: [{ unit: "lovelace", quantity: "4000000" }, { unit: oracle.policyId + oracle.tokenName, quantity: "1" }],
    plutusData: serializeData(fxReportData(report, evidence), "Mesh"),
  } } };
}

it("derives separate singleton identities from distinct pinned seeds without attaching a Cardano asset to a fiat pair", () => {
  const btcOracle = majorUsdPublisherOracle(btc, "preprod", "BTC/USD");
  const ethOracle = majorUsdPublisherOracle(eth, "preprod", "ETH/USD");
  const adaOracle = adaPublisherOracle({ ...preprod, seed: { ...seed, outputIndex: 2 } }, "preprod");
  expect(new Set([btcOracle.policyId, ethOracle.policyId, adaOracle.policyId]).size).toBe(3);
  expect(new Set([btcOracle.address, ethOracle.address, adaOracle.address]).size).toBe(3);
  expect(btcOracle).toMatchObject({ pair: "BTC/USD", tokenName: "4144" });
  expect(btcOracle).not.toHaveProperty("stableAsset");
  expect(() => majorUsdPublisherOracle(btc, "preprod", "ETH/USD")).toThrow(/deployment must be for ETH/);
  expect(() => majorUsdPublisherOracle(eth, "preview", "ETH/USD")).toThrow(/deployment or network/);
});

it("authenticates pair-bound trade evidence and rejects a report for another market before touching a wallet", async () => {
  const reading = readingFor(btc);
  expect(readMajorUsdPublisherEvidence(reading, "BTC/USD")).toEqual(quoteFor("BTC/USD").observations);
  expect(() => readMajorUsdPublisherEvidence(reading, "ETH/USD")).toThrow(/Incorrect market pair/);
  expect(() => readAdaPublisherEvidence(reading)).toThrow(/Incorrect market pair/);
  await expect(buildMajorUsdPublication(input, btc, quoteFor("ETH/USD"))).rejects.toThrow(/BTC\/USD trade evidence/);
  await expect(buildMajorUsdPublication(input, eth, quoteFor("ETH/USD"), reading)).rejects.toThrow(/Incorrect market pair/);
});
