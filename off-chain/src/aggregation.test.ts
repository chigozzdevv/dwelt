import {
  mConStr0, mConStr1, scriptAddress, serializeAddressObj, serializeData, type UTxO,
} from "@meshsdk/core";
import { expect, it } from "vitest";
import { activityData, consensus, readActivity, track } from "./aggregation.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";
import { readPools, reserves, type Rule, rulesFor, type Snapshot } from "./reserves.js";

const hash = "aa".repeat(28);
const poolAddress = serializeAddressObj(scriptAddress(hash), 0);
const base = { policyId: "bb".repeat(28), tokenName: "01" };
const source = { poolScriptHash: hash, authPolicy: hash, authName: "4d5350", lpName: "cc".repeat(32), base, quote: ADA };
const limits = { minDepth: 1000, maxIdleMs: 300, minChangeBps: 10 };
const primary = { ...limits, protocol: "minswap-v2" as const };
const sundae: Rule = { ...limits, protocol: "sundae-v3", poolAddress,
  source: { ...source, authName: "000de140" + "dd".repeat(28), lpName: null } };
const rapid: Rule = { ...limits, protocol: "wingriders-rapid", poolAddress,
  source: { ...source, authName: "50", lpName: "ee".repeat(32) } };
const aggregation = { primary, additional: [sundae, rapid], maxSpreadBps: 100, quorum: 2 };
const config = { source, poolAddress, aggregation, maxStalenessMs: 100 };
const rules = rulesFor(config);
const range = { from: 300, until: 310 };
const sample = (ada: number, tokens = 10000, changedAfter = 100): Snapshot =>
  ({ tokens: BigInt(tokens), lovelace: BigInt(ada), changedAfter: BigInt(changedAfter) });

it("rejects repeated identities, another pair, invalid activity windows and minority rules", () => {
  for (const change of [
    { additional: [sundae, sundae] }, { additional: [sundae, rapid, sundae] },
    { additional: [sundae], quorum: 1 }, { quorum: 4 }, { maxSpreadBps: 1001 },
    { primary: { ...primary, minChangeBps: 0 } }, { primary: { ...primary, maxIdleMs: 100 } },
    { additional: [{ ...sundae, source: { ...sundae.source, base: { ...base, tokenName: "02" } } }] },
    { additional: [{ ...rapid, source: { ...rapid.source, authPolicy: "ff".repeat(28) } }] },
  ]) expect(() => rulesFor({ ...config, aggregation: { ...aggregation, ...change } })).toThrow();
});

it("tracks only opposite reserve moves meeting both thresholds and forgets activity after a depth loss", () => {
  const before = Array(3).fill(sample(10000));
  const next = (samples: Snapshot[]) => track(rules, before, samples, 240n, 1000).map(s => s.changedAfter);
  expect(next([sample(10000), sample(10010, 9991), sample(10050, 10050)])).toEqual([100n, 100n, 100n]);
  expect(next([sample(10010, 9990), sample(9990, 10010), sample(999, 10100)])).toEqual([240n, 240n, 0n]);
  expect(() => next([sample(10000)])).toThrow();
});

it("requires activity through expiry and counts only participating depth", () => {
  const states = [sample(10000), sample(10100), sample(1000000, 10000, 99)];
  const result = consensus(rules, states, 1000, range);
  expect(result.sources.map(s => s.status)).toEqual(["included", "included", "inactive"]);
  expect(result.quote).toEqual({ price: PRICE_SCALE * 1005n / 1000n, depth: 20100n });
  expect(consensus(rules, states, 1000, { from: 301, until: 311 }).quote).toBeNull();
  expect(consensus(rules, states, 1000, { from: 300, until: 401 }).quote).toBeNull();
  const thin = consensus(rules, states, 10001, range);
  expect(thin.sources.map(s => s.status)).toEqual(["thin", "eligible", "inactive"]);
  expect(thin.quote).toBeNull();
});

it("rejects overlapping majorities and never weights an outlier by the liquidity it supplies", () => {
  const decide = (prices: number[], quorum = 2) =>
    consensus({ ...rules, quorum }, prices.map(p => sample(p)), 1000, range);
  expect(decide([10100, 10040, 10000]).quote?.price).toBe(PRICE_SCALE * 1004n / 1000n);
  expect(decide([10000, 10100, 10200]).quote).toBeNull();
  expect(decide([10000, 10100, 500000], 3).quote).toBeNull();
  expect(decide([10000, 10100, 500000]).sources[2].status).toBe("outlier");
  expect(decide([10100, 2000, 10000]).quote?.depth).toBe(20100n);
  expect(() => decide([10000, 10100])).toThrow();
});

function minswap(tokenName: string): UTxO {
  const data = mConStr0([mConStr0([mConStr0([hash])]), assetData(ADA), assetData({ ...base, tokenName }),
    500, 2000, 1000, 30, 30, mConStr1([]), mConStr0([])]);
  return { input: { txHash: tokenName.repeat(32), outputIndex: 0 }, output: { address: poolAddress,
    plutusData: serializeData(data, "Mesh"), amount: [{ unit: "lovelace", quantity: "10000000" },
      { unit: base.policyId + base.tokenName, quantity: "1000" }, { unit: hash + source.authName, quantity: "1" },
      { unit: hash + source.lpName, quantity: "45" }] } };
}

it("disambiguates shared LP markers using authenticated pairs and refuses missing or ambiguous outputs", async () => {
  const one = rulesFor({ ...config, aggregation: { ...aggregation, additional: [], quorum: 1 } });
  const read = (rows: UTxO[]) => readPools({ fetchAddressUTxOs: async () => rows }, one, 300);
  const actual = minswap("01");
  expect((await read([minswap("02"), actual]))[0].snapshot).toEqual(sample(2000, 1000, 0));
  await expect(read([minswap("02")])).rejects.toThrow(/found 0/);
  await expect(read([actual, { ...actual, input: { ...actual.input, outputIndex: 1 } }])).rejects.toThrow(/found 2/);
  actual.output.amount[1].quantity = "999";
  expect(() => reserves(actual, rules.pools[0], 300)).toThrow(/Unfunded/);
  actual.output.amount.pop();
  expect(() => reserves(actual, rules.pools[0], 300)).toThrow(/Unauthenticated/);
});

it("matches the activity NFT and price in one address snapshot across updates", () => {
  const unit = hash + "ca";
  const output = (txHash: string, asset: string): UTxO => ({
    input: { txHash, outputIndex: asset === unit ? 0 : 1 },
    output: { address: poolAddress, amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: asset, quantity: "1" }],
      plutusData: serializeData(activityData([sample(12000)], 1000), "Mesh") },
  });
  const price = output("11".repeat(32), unit);
  const activity = output(price.input.txHash, unit + "01");
  const old = output("22".repeat(32), unit + "01");
  const read = (rows: UTxO[]) => readActivity(rows, price, unit, 1, 200n);
  expect(read([old, price, activity]).states).toEqual([sample(12000)]);
  expect(() => read([price, old])).toThrow(/matching/);
  expect(() => read([price, activity, activity])).toThrow(/matching/);
});
