import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuiltTx } from "@meshsdk/core";
import { expect, it, vi } from "vitest";

import { recordAdaDelivery } from "./ada-delivery.js";
import { checkNativeDelivery, runNativeCommand } from "./native-cli.js";
import type { DweltEnv } from "./node.js";
import { initialFeed, type PoolFeedState } from "./oracle.js";
import { ADA, PRICE_SCALE } from "./pool.js";

const adapters = vi.hoisted(() => ({
  findCurrent: vi.fn(),
  restore: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("./oracle.js", async (original) => ({
  ...await original<typeof import("./oracle.js")>(),
  DweltOracle: class {
    readonly policyId = "aa".repeat(28);
    readonly address = "feed-address";
    findCurrent = adapters.findCurrent;
    current = adapters.findCurrent;
  },
}));

vi.mock("./node.js", async (original) => ({
  ...await original<typeof import("./node.js")>(),
  createWalletFromEnv: vi.fn(async () => ({ provider: { get: async () => ({ slot: 4_000, time: 4 }) } })),
  resolveNetwork: vi.fn(async () => "devnet"),
}));

vi.mock("./ada-delivery.js", async (original) => ({
  ...await original<typeof import("./ada-delivery.js")>(),
  restoreAdaDelivery: adapters.restore,
  clearAdaDelivery: adapters.clear,
}));

const consumedHash = "bb".repeat(32);
const deliveryHash = "cc".repeat(32);
const alternateHash = "dd".repeat(32);

function state(txHash: string, from: number): PoolFeedState {
  return {
    utxo: { input: { txHash, outputIndex: 0 }, output: { address: "feed-address", amount: [] } },
    datum: initialFeed({ base: { policyId: "aa".repeat(28), tokenName: "01" }, quote: ADA },
      { price: PRICE_SCALE, depth: 100_000_000n }, { from, until: from + 1_000 }),
  };
}

const reference = { txHash: consumedHash, outputIndex: 0, observedAtMs: "2000" };

it("keeps retrying the same signed native observation when an indexer returns an older output", async () => {
  const findCurrent = vi.fn()
    .mockResolvedValueOnce(state(alternateHash, 1_000))
    .mockResolvedValueOnce(state(alternateHash, 3_000));
  const check = vi.fn(async () => ({ state: "pending" as const, validUntilMs: 60_000 }));
  const provider = { get: async () => ({ slot: 4_000, time: 4 }) };
  const delivery = { check, txHash: deliveryHash, reference };
  expect(await checkNativeDelivery({ findCurrent }, provider, delivery)).toMatchObject({ state: "pending" });
  expect(check).toHaveBeenCalledExactlyOnceWith(4_000, alternateHash);
  expect(await checkNativeDelivery({ findCurrent }, provider, delivery)).toEqual({ state: "superseded" });
  expect(check).toHaveBeenCalledTimes(1);
});

it("returns the registered feed while leaving a keeper's pending observation alone", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dwelt-native-cli-"));
  const file = join(directory, "feed.json");
  const check = vi.fn(async () => ({ state: "confirmed" as const }));
  const env = { provider: { kind: "yaci", url: "http://127.0.0.1/" } } as DweltEnv;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    writeFileSync(file, JSON.stringify({ feedVersion: "native", network: "devnet", feedName: "01" }));
    adapters.findCurrent.mockResolvedValue(state(consumedHash, 2_000));
    adapters.restore.mockResolvedValue({ txHash: deliveryHash, reference, check });
    await runNativeCommand("feed-register", ["fixture", file], env);
    expect(check).not.toHaveBeenCalled();
    expect(adapters.clear).not.toHaveBeenCalled();
    expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({ feedOutRef: `${consumedHash}#0`, manifest: file });
  } finally {
    stdout.mockRestore();
    rmSync(directory, { recursive: true, force: true });
    adapters.restore.mockReset();
    adapters.findCurrent.mockReset();
    adapters.clear.mockClear();
  }
});

it("keeps the first signed journal intact when a second publication targets the same file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dwelt-native-journal-"));
  const file = join(directory, "feed.pending.json");
  const initialTx = { txHash: deliveryHash, validity: { until: 60_000 }, sign: vi.fn(async () => {}),
    submit: vi.fn(), toJSON: () => ({ signedTx: "first-signed-payload" }) } as unknown as BuiltTx;
  const nextTx = { ...initialTx, txHash: alternateHash, toJSON: () => ({ signedTx: "second-signed-payload" }) } as unknown as BuiltTx;
  try {
    await recordAdaDelivery(initialTx, "feed-unit", file, reference);
    await expect(recordAdaDelivery(nextTx, "feed-unit", file, reference)).rejects.toMatchObject({ code: "EEXIST" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      policyId: "feed-unit", transaction: { signedTx: "first-signed-payload" }, reference,
    });
    expect(readdirSync(directory)).toEqual(["feed.pending.json"]);
    expect(initialTx.submit).not.toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
