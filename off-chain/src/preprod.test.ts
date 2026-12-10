import { mConStr0, mConStr2, serializeData } from "@meshsdk/core";
import { expect, it, vi } from "vitest";

import { inspectPreprod, readCharli3Quote } from "./preprod.js";

// Preprod output 6f518a1d46d9bcb00ca0a62cf467e111fe27a66deaf294db4472b0fe46014f52#1.
const observed = "d8799fd87b9fa3001a000638bc011b0000019b1c5dabb6021b0000019b1c7922f6ffff";
const start = Date.parse("2025-12-14T10:17:39.510Z");
const end = Date.parse("2025-12-14T10:47:39.510Z");

it("reads the USD per ADA price and publication interval from the Preprod output", () => {
  expect(readCharli3Quote(observed, end + 1)).toEqual({
    lastPublishedUsdPerAda: "0.407740",
    publishedAt: "2025-12-14T10:17:39.510Z",
    expiresAt: "2025-12-14T10:47:39.510Z",
    status: "expired",
  });
});

it.each([
  [start - 1, "future"], [start, "within-validity"],
  [end - 1, "within-validity"], [end, "expired"],
] as const)("classifies the quote at %i as %s", (at, status) => {
  expect(readCharli3Quote(observed, at).status).toBe(status);
});

it.each([
  { reason: "a missing field", entries: [[0, 1], [1, start]] },
  { reason: "an unknown field in place of expiry", entries: [[0, 1], [1, start], [3, end]] },
  { reason: "a zero price", entries: [[0, 0], [1, start], [2, end]] },
  { reason: "a reversed interval", entries: [[0, 1], [1, end], [2, start]] },
  { reason: "an empty interval", entries: [[0, 1], [1, start], [2, start]] },
])("rejects a feed with $reason", ({ entries }) => {
  const values = new Map(entries.map(([key, value]) => [BigInt(key), BigInt(value)]));
  const datum = serializeData(mConStr0([mConStr2([values])]), "Mesh");
  expect(() => readCharli3Quote(datum, start)).toThrow(/Charli3/);
});

it("rejects another datum constructor", () => {
  const datum = serializeData(mConStr0([mConStr0([])]), "Mesh");
  expect(() => readCharli3Quote(datum, start)).toThrow(/Plutus constructor/);
});

it("reports an unavailable pool independently of an expired ADA/USD observation", async () => {
  const address = "addr_test1wzn5ee2qaqvly3hx7e0nk3vhm240n5muq3plhjcnvx9ppjgf62u6a";
  const api = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/tip")) return Response.json([{ block_time: 1796946694 }]);
    if (!String(url).includes(address)) return new Response(null, { status: 503 });
    return Response.json([{
      address, tx_hash: "6f518a1d46d9bcb00ca0a62cf467e111fe27a66deaf294db4472b0fe46014f52", tx_index: 1,
      block_time: 1765707500, value: "2000000", is_spent: false, inline_datum: { bytes: observed },
      asset_list: [{ policy_id: "1116903479e7320b8e4592207aaebf627898267fcd80e2d9646cbf07",
        asset_name: "4f7261636c6546656564", quantity: "1" }],
    }]);
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(end);
  try {
    expect(await inspectPreprod()).toMatchObject({
      lookupsComplete: false, minswap: { error: expect.stringContaining("503") },
      charli3: { status: "expired", lastPublishedUsdPerAda: "0.407740" },
    });
  } finally {
    now.mockRestore();
    api.mockRestore();
  }
});
