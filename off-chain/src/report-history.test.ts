import assert from "node:assert/strict";
import { test } from "vitest";
import { mConStr0, serializeData } from "@meshsdk/core";
import { fxReportData } from "./fx.js";
import { readAdaHistory } from "./report-history.js";

const feed = { address: "test-script", policyId: "a".repeat(56), tokenName: "4144", maxAgeMs: 120_000 };
const first = "f".repeat(64);

const hashAt = (index: number) => index.toString(16).padStart(64, "0");
const unit = feed.policyId + feed.tokenName;
const bytes = (text: string) => Buffer.from(text).toString("hex");
const noWait = async () => undefined;

function transaction(hash: string, block: number, time: number, observedAtMs: bigint) {
  const report = { stableUsdMicros: 125_000n, observedAtMs, expiresAtMs: observedAtMs + 120_000n };
  const trades = ["coinbase", "kraken"].map(venue =>
    mConStr0([bytes(venue), bytes("ADA/USD"), bytes("1"), observedAtMs, report.stableUsdMicros]));
  return {
    row: { tx_hash: hash, block_height: block, block_time: time },
    output: {
      input: { txHash: hash, outputIndex: 0 },
      output: {
        address: feed.address,
        amount: [{ unit: "lovelace", quantity: "4000000" }, { unit, quantity: "1" }],
        plutusData: serializeData(fxReportData(report, trades), "Mesh"),
      },
    },
  };
}

test("exports an anchored snapshot in report order, including expiry-to-confirmation gaps", async () => {
  const second = hashAt(2);
  const anchor = hashAt(1);
  const transactions = [
    transaction(first, 1, 101, 100_000n),
    transaction(anchor, 2, 241, 237_000n),
    transaction(second, 2, 241, 235_000n),
    transaction(hashAt(3), 3, 251, 248_000n),
  ];
  const queried: string[] = [];
  const provider = {
    get: async () => transactions.map(entry => entry.row),
    fetchUTxOs: async (hash: string) => {
      queried.push(hash);
      return [transactions.find(({ row }) => row.tx_hash === hash)!.output];
    },
  };
  const result = await readAdaHistory(provider, feed, first, anchor, noWait);
  assert.equal(result.reportCount, 3);
  assert.deepEqual(result.history.map(entry => entry.transaction), [first, second, anchor]);
  assert.deepEqual(queried, [first, anchor, second]);
  assert.deepEqual(result.gaps.map(gap => [gap.durationMs, gap.afterTransaction, gap.nextTransaction]),
    [[21_000n, first, second]]);
  assert.equal(result.history[0].observedAt, "1970-01-01T00:01:40.000Z");
  assert.equal(result.history[0].sourceTrades.length, 2);
  assert.deepEqual(await readAdaHistory(provider, feed, first, anchor, noWait), result);
});

test("paginates from inception, deduplicates overlapping rows, and stops at the anchor", async () => {
  const transactions = Array.from({ length: 102 }, (_, index) =>
    transaction(index ? hashAt(index) : first, index + 1, 101 + index, 100_000n + BigInt(index) * 1_000n));
  const byHash = new Map(transactions.map(entry => [entry.row.tx_hash, entry.output]));
  const requested: number[] = [];
  const provider = {
    get: async (url: string) => {
      const page = Number(new URL(url, "https://example.com").searchParams.get("page"));
      requested.push(page);
      return (page === 1 ? transactions.slice(0, 100) : transactions.slice(99)).map(entry => entry.row);
    },
    fetchUTxOs: async (hash: string) => [byHash.get(hash)!],
  };
  const result = await readAdaHistory(provider, feed, first, hashAt(100), noWait);
  assert.equal(result.reportCount, 101);
  assert.deepEqual(requested, [1, 2]);
  await assert.rejects(readAdaHistory({ ...provider, fetchUTxOs: async () => [] }, feed, first, hashAt(100), noWait), /Could not verify/);
});
