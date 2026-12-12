import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mConStr0, serializeData, type UTxO } from "@meshsdk/core";
import { expect, it, vi } from "vitest";
import { NativeFeedArchive, nativeHistoryProvider, type NativeHistoryProvider } from "./native-history.js";

const hex = (number: number) => number.toString(16).padStart(64, "0");
const registrationSeed = { txHash: hex(5), outputIndex: 0 };
const base = { policyId: "aa".repeat(28), tokenName: "54455354" };
const quote = { policyId: "", tokenName: "" };
const policyId = "bb".repeat(28);
const tokenName = "cc".repeat(28);
const identity = {
  network: "preprod", address: "script", policyId, tokenName, unit: policyId + tokenName,
  registrationSeed, base, quote, windowMs: 60_000, maxStalenessMs: 40_000, warmup: 2, scale: "1000000000000",
};
const time = (height: number) => 1_800_000_000 + height * 30;
const row = (height: number) => ({ tx_hash: hex(height), block_height: height, block_time: time(height) });
const feedRef = (height: number) => ({ txHash: hex(height), outputIndex: 0 });
const block = (height: number) => ({ height, hash: hex(height + 1_000) });

function feedOutput(height: number, asset = base): UTxO {
  const initial = height === 100;
  const price = 500_000_000_000n;
  const observed = BigInt(time(height)) * 1_000n - 1_000n;
  const cbor = serializeData(mConStr0([
    mConStr0([asset.policyId, asset.tokenName]), mConStr0([quote.policyId, quote.tokenName]),
    price, observed, observed + 2_000n, initial ? 0 : 1, initial ? 0n : price * 30_000n,
    price, 50_000_000_000n, initial ? [mConStr0([observed, 0])] : [],
  ]), "Mesh");
  return { input: feedRef(height), output: { address: identity.address,
    amount: [{ unit: "lovelace", quantity: "15000000" }, { unit: identity.unit, quantity: "1" }], plutusData: cbor } };
}

function ledger(heights: number[], latest = 111) {
  const source = {
    tip: vi.fn(async () => block(latest)),
    block: vi.fn(async (height: number) => block(height)),
    transactions: vi.fn(async (after: number, through: number) => heights.filter(
      height => height > after && height <= through,
    ).map(row)),
    transaction: vi.fn(async ({ block_height: height }: ReturnType<typeof row>) => ({
      block: block(height), confirmedAtMs: time(height) * 1_000,
      inputs: [height === 100 ? registrationSeed : feedRef(heights[heights.indexOf(height) - 1])],
    })),
    outputs: vi.fn(async (hash: string) => [feedOutput(Number(BigInt(`0x${hash}`)))]),
  } satisfies NativeHistoryProvider;
  return { source, setTip: (height: number) => { latest = height; } };
}

async function withArchive(fn: (archive: NativeFeedArchive, state: string) => Promise<void>) {
  const state = await mkdtemp(join(tmpdir(), "dwelt-native-history-test-"));
  try { await fn(new NativeFeedArchive(state, identity), state); }
  finally { await rm(state, { recursive: true, force: true }); }
}

it("waits for finality and resumes from its verified cursor without fabricating early marks", () => withArchive(async (archive, state) => {
  const chain = ledger([100, 101]);
  expect(await archive.sync(chain.source)).toMatchObject({ added: 0 });
  expect(await archive.status()).toMatchObject({ checkpoint: null, stateCount: 0 });
  chain.setTip(112);
  expect(await archive.sync(chain.source)).toMatchObject({ added: 1 });
  expect((await archive.status()).latest).toMatchObject({ transaction: hex(100), twapAtConfirmation: null });
  chain.setTip(113);
  const resumed = new NativeFeedArchive(state, identity);
  expect(await resumed.sync(chain.source)).toMatchObject({ added: 1 });
  expect(await resumed.sync(chain.source)).toMatchObject({ added: 0 });
  const cursor = await resumed.status();
  const history = [];
  for await (const report of resumed.states(cursor)) history.push(report);
  expect(cursor).toMatchObject({ checkpoint: block(101), segmentCount: 2, stateCount: 2 });
  expect(history.map(entry => entry.transaction)).toEqual([hex(100), hex(101)]);
  expect(history[1].previousOutput).toBe(history[0].output);
  expect(chain.source.outputs.mock.calls).toEqual([[hex(100)], [hex(101)]]);
}));

it("reads the ordered tail across variable segment sizes without opening older segments", () => withArchive(async (archive, directory) => {
  const chain = ledger([100, 101, 102, 103, 104], 113);
  await archive.sync(chain.source);
  chain.setTip(115);
  await archive.sync(chain.source);
  chain.setTip(116);
  await archive.sync(chain.source);
  const cursor = await archive.status();
  expect((await archive.tail(20, cursor)).map(state => state.transaction)).toEqual([100, 101, 102, 103, 104].map(hex));
  await rm(join(directory, "native-states-00000001.json"));
  expect((await archive.tail(2, cursor)).map(state => state.transaction)).toEqual([103, 104].map(hex));
  await expect(archive.tail(4, cursor)).rejects.toThrow(/missing or inconsistent native archive segment 1/i);
}));

it("checks the cursor and links between the segments included in the tail", () => withArchive(async (archive, directory) => {
  const chain = ledger([100, 101], 112);
  await archive.sync(chain.source);
  chain.setTip(113);
  await archive.sync(chain.source);
  const cursor = await archive.status();
  const latestPath = join(directory, "native-states-00000002.json");
  const latest = JSON.parse(await readFile(latestPath, "utf8"));
  latest.previousHash = hex(99);
  await writeFile(latestPath, JSON.stringify(latest));
  await expect(archive.tail(2, cursor)).rejects.toThrow(/missing or inconsistent native archive segment 1/i);
  await expect(archive.tail(1, { ...cursor, checkpoint: block(99) })).rejects.toThrow(/missing or inconsistent native archive segment 2/i);
}));

it("refuses a foreign or corrupt output without advancing the durable cursor", () => withArchive(async (archive) => {
  const { source } = ledger([100, 101], 113);
  source.outputs.mockResolvedValueOnce([feedOutput(100)]).mockResolvedValueOnce([
    feedOutput(101, { ...base, tokenName: "00" }),
  ]);
  await expect(archive.sync(source)).rejects.toThrow(/inconsistent feed state/);
  expect((await archive.status()).checkpoint).toBeNull();
  const original = feedOutput(100);
  source.outputs.mockResolvedValueOnce([{ ...original, output: { ...original.output, address: "foreign" } }]);
  await expect(archive.sync(source)).rejects.toThrow(/exact native feed output/);
  source.outputs.mockResolvedValueOnce([{ ...original, output: { ...original.output, plutusData: "d87980" } }]);
  await expect(archive.sync(source)).rejects.toThrow(/constructor/);
  expect((await archive.status()).stateCount).toBe(0);
}));

it("requires registration and refuses asset history gaps before saving", () => withArchive(async (archive) => {
  const { source } = ledger([100, 101], 113);
  source.transactions.mockResolvedValueOnce([row(101)]);
  await expect(archive.sync(source)).rejects.toThrow(/registration seed/);
  source.transaction.mockResolvedValueOnce({
    block: block(100), confirmedAtMs: time(100) * 1_000, inputs: [registrationSeed],
  }).mockResolvedValueOnce({ block: block(101), confirmedAtMs: time(101) * 1_000, inputs: [feedRef(99)] });
  await expect(archive.sync(source)).rejects.toThrow(/predecessor/);
  expect((await archive.status()).stateCount).toBe(0);
}));

it("rejects duplicate and reordered rows atomically", () => withArchive(async (archive) => {
  const { source } = ledger([100, 101], 113);
  source.transactions.mockResolvedValueOnce([row(100), row(100)]);
  await expect(archive.sync(source)).rejects.toThrow(/duplicate or out-of-order/);
  source.transactions.mockResolvedValueOnce([row(100), row(101), row(100)]);
  await expect(archive.sync(source)).rejects.toThrow(/duplicate or out-of-order/);
  expect((await archive.status()).checkpoint).toBeNull();
}));

it("preserves the stored history if the indexed checkpoint changes after restart", () => withArchive(async (archive, state) => {
  const { source, setTip } = ledger([100, 101], 112);
  await archive.sync(source);
  const original = await archive.status();
  setTip(113);
  source.block.mockResolvedValueOnce({ ...block(100), hash: hex(90) });
  const resumed = new NativeFeedArchive(state, identity);
  await expect(resumed.sync(source)).rejects.toThrow(/checkpoint changed/);
  expect(await resumed.status()).toEqual(original);
}));

it("ignores and replaces a segment left before the atomic cursor update", () => withArchive(async (archive, state) => {
  const { source } = ledger([100], 112);
  await writeFile(join(state, "native-states-00000001.json"), '{ "interrupted": true }');
  const empty = await archive.status();
  expect(empty).toMatchObject({ segmentCount: 0, stateCount: 0, latest: null });
  expect((await archive.states(empty).next()).done).toBe(true);
  expect(await archive.sync(source)).toMatchObject({ added: 1 });
  const saved = await archive.status();
  expect(saved).toMatchObject({ segmentCount: 1, stateCount: 1 });
  await expect(archive.states(saved).next()).resolves.toMatchObject({ value: { transaction: hex(100) } });
}));

it("normalizes Koios transaction inputs and omits reference and collateral inputs", async () => {
  const chain = {
    get: vi.fn(), fetchUTxOs: vi.fn(),
    post: vi.fn(async () => [{
      tx_hash: hex(100), block_height: 100, block_hash: block(100).hash, tx_timestamp: time(100),
      inputs: [
        { tx_hash: registrationSeed.txHash, tx_index: registrationSeed.outputIndex },
        { tx_hash: hex(6), tx_index: 1, reference: true },
        { tx_hash: hex(7), tx_index: 2, collateral: true },
      ],
    }]),
  };
  const adapter = nativeHistoryProvider(chain, "koios", identity);
  expect(await adapter.transaction(row(100))).toMatchObject({ inputs: [registrationSeed], block: block(100) });
  expect(chain.post).toHaveBeenCalledWith("tx_info", { _tx_hashes: [hex(100)], _inputs: true });
});

it("reads the block hash and time separately when Yaci omits them from a transaction", async () => {
  const chain = {
    fetchUTxOs: vi.fn(),
    get: vi.fn(async (path: string) => {
      if (path === `txs/${hex(100)}`) return { hash: hex(100), block_height: 100, slot: 10 };
      if (path === `txs/${hex(100)}/utxos`) return {
        inputs: [{ tx_hash: registrationSeed.txHash, output_index: registrationSeed.outputIndex }],
      };
      if (path === "blocks/100") return { ...block(100), slot: 10, time: time(100) };
      throw new Error("Unexpected request");
    }),
  };
  const adapter = nativeHistoryProvider(chain, "yaci", identity, 0);
  expect(await adapter.transaction(row(100))).toEqual({
    inputs: [registrationSeed], block: block(100), confirmedAtMs: time(100) * 1_000,
  });
});

it("resumes Yaci's paginated indexes at the archived count and caps by safe height locally", async () => {
  const chain = {
    fetchUTxOs: vi.fn(),
    get: vi.fn(async (path: string) => {
      const { searchParams } = new URL(path, "http://localhost");
      if (searchParams.get("page") !== "2" || searchParams.get("count") !== "24") throw new Error("Unexpected page");
      return [124, 125, 126, 127, 128, 129].map(row);
    }),
  };
  const adapter = nativeHistoryProvider(chain, "yaci", identity, 0);
  expect(await adapter.transactions(123, 127, 24)).toEqual([124, 125, 126, 127].map(row));
});

it("accepts an empty baseline only for a composite feed and never returns a suspended TWAP", () =>
  withArchive(async (legacy, state) => {
    const chain = ledger([100], 112);
    const output = feedOutput(100);
    const observed = BigInt(time(100)) * 1_000n - 1_000n;
    output.output.plutusData = serializeData(mConStr0([
      mConStr0([base.policyId, base.tokenName]), mConStr0(["", ""]), 0, observed, observed + 2_000n,
      0, 0, 0, 0, [mConStr0([observed, 0])],
    ]), "Mesh");
    chain.source.outputs.mockResolvedValue([output]);
    await expect(legacy.sync(chain.source)).rejects.toThrow(/inconsistent/);
    const composite = new NativeFeedArchive(state, { ...identity, composite: true });
    expect(await composite.sync(chain.source)).toMatchObject({ added: 1 });
    expect((await composite.status()).latest).toMatchObject({ depth: "0", twapAtConfirmation: null });
  }));
