import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type BuiltTx, TxBuilder } from "@meshsdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordAdaDelivery } from "./ada-delivery.js";
import { checkNativeDelivery, runNativeCommand } from "./native-cli.js";
import { keeperSources, keeperWidth, nativeKeeper } from "./native-keeper.js";
import { type DweltEnv, resolveNetwork } from "./node.js";
import { initialFeed, type PoolFeedState } from "./oracle.js";
import { ADA, PRICE_SCALE } from "./pool.js";
import * as settings from "./settings.js";

vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: vi.fn(),
}));

const adapters = vi.hoisted(() => ({
  findCurrent: vi.fn(),
  buildReference: vi.fn(),
  referenceWitness: vi.fn(),
  waitForTx: vi.fn(),
  observe: vi.fn(),
  restore: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("./oracle.js", async (original) => ({
  ...await original<typeof import("./oracle.js")>(),
  buildFeedReference: adapters.buildReference,
  DweltOracle: class {
    readonly policyId = "aa".repeat(28);
    readonly address = "feed-address";
    findCurrent = adapters.findCurrent;
    current = adapters.findCurrent;
    referenceWitness = adapters.referenceWitness;
    observe = adapters.observe;
  },
}));

vi.mock("./node.js", async (original) => ({
  ...await original<typeof import("./node.js")>(),
  createWalletFromEnv: vi.fn(async () => ({
    provider: { get: async () => ({ slot: 4_000, time: 4 }) },
    wallet: { getChangeAddress: async () => "keeper-address" },
  })),
  waitForTx: adapters.waitForTx,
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

it("reserves more confirmation time when the chain tip is older and respects the Settings limit", () => {
  expect(keeperWidth(100_000, 120_000, 100_000)).toBe(70_000);
  expect(keeperWidth(100_000, 120_000, 102_400)).toBe(73_000);
  expect(keeperWidth(100_000, 120_000, 102_400, true)).toBe(108_000);
  expect(keeperWidth(100_000, 120_000, 142_000, false, 140_000)).toBe(72_000);
  expect(() => keeperWidth(100_000, 120_000, 180_000, false, 178_000)).toThrow(/tip/);
  expect(keeperWidth(100_000, 120_000, 175_000)).toBe(120_000);
  expect(keeperWidth(100_000, 60_000, 105_000)).toBe(60_000);
  expect(() => keeperWidth(100_000, 120_000, 175_001)).toThrow(/tip/);
  expect(() => keeperWidth(100_000, 120_000, 97_999)).toThrow(/tip/);
});

it("reaches the first eligible Preprod block before a 111-second gap and widens only a retry of that input", async () => {
  const start = Date.parse("2026-12-12T17:51:05Z");
  const previous = state(consumedHash, start);
  previous.datum.lastObservationUpperMs = BigInt(start + keeperWidth(start, 120_000, start + 4_000));
  let tip = start + 100_000;
  const eligible = Number(previous.datum.lastObservationUpperMs) + settings.DEFAULT_PARAMS.minGapMs;
  let now = tip + 4_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const params = vi.spyOn(settings, "readSettings").mockResolvedValue({
    params: settings.DEFAULT_PARAMS,
  } as Awaited<ReturnType<typeof settings.readSettings>>);
  const observe = vi.fn(async (width: number) => {
    const from = Math.max(tip, eligible);
    return { validity: { from, until: from + width } };
  });
  const source = {
    oracle: { current: async () => previous, observe },
    provider: { get: async () => ({ slot: tip / 1_000, time: tip / 1_000 }) },
  } as unknown as Parameters<typeof nativeKeeper>[0];
  const keeper = nativeKeeper(source, { provider: { kind: "koios" } } as DweltEnv,
    { network: "preprod" } as Parameters<typeof nativeKeeper>[2]);
  try {
    expect(await keeper.prepare(undefined)).toEqual({ waitMs: 30_000 });
    tip = Date.parse("2026-12-12T17:54:13Z");
    now = eligible + 1_000;
    expect(await keeper.prepare(undefined)).toEqual({ waitMs: 2_000 });
    expect(observe).not.toHaveBeenCalled();
    now = eligible + 2_000;
    const first = await keeper.prepare(undefined);
    expect(first?.built?.validity?.from).toBe(eligible);
    expect(now).toBeLessThan(Date.parse("2026-12-12T17:54:37Z"));
    expect(first?.built?.validity?.until).toBeGreaterThan(Date.parse("2026-12-12T17:54:37Z"));
    expect(observe).toHaveBeenCalledWith(72_000, previous, undefined, "eligible");
    tip = Date.parse("2026-12-12T17:56:28Z");
    now = tip + 4_000;
    await keeper.prepare(undefined, undefined, { txHash: consumedHash, outputIndex: 1 });
    await keeper.prepare(undefined, undefined, previous.utxo.input);
    expect(observe.mock.calls.map(([width]) => width)).toEqual([72_000, 74_000, 109_000]);
  } finally {
    clock.mockRestore();
    params.mockRestore();
  }
});

it("retries provider failures and unusable tips but never a valid stale result or identity error", async () => {
  type Source = Parameters<typeof keeperSources>[0];
  const primary = {} as Source, backup = {} as Source;
  const connect = vi.fn(async () => backup);
  const read = keeperSources(primary, connect);
  await expect(read(async source => source === primary ? "stale" : "live")).resolves.toBe("stale");
  await expect(read(async () => { throw new Error("Wrong NFT"); })).rejects.toThrow("Wrong NFT");
  expect(connect).not.toHaveBeenCalled();
  await expect(read(async source => keeperWidth(source === primary ? 1 : 100_000, 120_000, 100_000))).resolves.toBe(70_000);
  await expect(read(async source => {
    if (source === primary) throw { status: 503 };
    return "ready";
  })).resolves.toBe("ready");
  expect(connect).toHaveBeenCalledTimes(2);
});

it("backs off a rate-limited backup while continuing to check the primary", async () => {
  type Source = Parameters<typeof keeperSources>[0];
  const primary = {} as Source, backup = {} as Source;
  const connect = vi.fn(async () => backup);
  const read = keeperSources(primary, connect);
  const offline = async (source: Source) => { throw { status: source === primary ? 503 : 429 }; };
  await expect(read(offline)).rejects.toThrow(/Both Preprod/);
  await expect(read(offline)).rejects.toEqual({ status: 503 });
  await expect(read(async source => source)).resolves.toBe(primary);
  expect(connect).toHaveBeenCalledOnce();
});

it("submits in the signing cycle and skips spent states returned by a lagging indexer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dwelt-keeper-"));
  const file = join(directory, "feed.json");
  const env = { network: "preprod", provider: { kind: "koios" } } as DweltEnv;
  const submit = vi.fn();
  try {
    writeFileSync(file, JSON.stringify({ feedVersion: "native", network: "preprod", feedName: "01" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(settings, "readSettings").mockResolvedValue({
      params: { ...settings.DEFAULT_PARAMS, minGapMs: 1_000 },
    } as Awaited<ReturnType<typeof settings.readSettings>>);
    const previous = state(consumedHash, 2_000);
    vi.spyOn(Date, "now").mockReturnValue(4_000);
    adapters.findCurrent.mockResolvedValueOnce(previous)
      .mockResolvedValueOnce(state(deliveryHash, 4_000)).mockResolvedValue(previous);
    adapters.observe.mockResolvedValue({
      txHash: deliveryHash, validity: { from: 4_000, until: Date.now() + 60_000 }, sign: vi.fn(), submit,
      toJSON: () => ({ signedTx: "signed-observation" }),
    });
    vi.mocked(sleep).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("stop keeper"));
    await expect(runNativeCommand("feed-keeper", [file], env)).rejects.toThrow("stop keeper");
    expect(submit).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    expect(submit).toHaveBeenCalledBefore(vi.mocked(sleep));
    expect(adapters.clear).toHaveBeenCalledOnce();
    expect(adapters.observe).toHaveBeenCalledOnce();
    expect(adapters.findCurrent).toHaveBeenCalledTimes(3);
    expect(adapters.observe).toHaveBeenCalledWith(70_000, previous, undefined, "eligible");
  } finally {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("feed-reference", () => {
  const env = { network: "preprod", provider: { kind: "koios" } } as DweltEnv;
  const script = { txHash: deliveryHash, outputIndex: 1 };
  const receipt = { unit: "aa".repeat(28) + "01", ...script };
  const transaction = { signedTx: "signed-reference" };
  const referenceOutput = { outputIndex: 1, address: "keeper-address",
    script: { type: "plutus", version: "V3", hash: "aa".repeat(28) } };
  let directory: string, file: string, stage: string, published: string;
  const publish = () => runNativeCommand("feed-reference", [file], env);

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "dwelt-reference-"));
    file = join(directory, "feed.json");
    stage = `${file}.reference-pending.json`;
    published = `${file}.reference.json`;
    writeFileSync(file, JSON.stringify({ feedVersion: "native", network: "preprod", feedName: "01" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(resolveNetwork).mockResolvedValue("preprod");
    adapters.findCurrent.mockResolvedValue(state(consumedHash, 2_000));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it("resumes the exact signed transaction and reuses the verified output on subsequent runs", async () => {
    const built = { ...transaction, txHash: deliveryHash, outputs: [referenceOutput],
      sign: vi.fn(), submit: vi.fn(), toJSON: () => transaction };
    adapters.buildReference.mockResolvedValue({ built, reference: script });
    const restore = vi.spyOn(TxBuilder.prototype, "restore").mockResolvedValue(built as unknown as BuiltTx);
    adapters.waitForTx.mockRejectedValueOnce(new Error("confirmation timed out"));
    await expect(publish()).rejects.toThrow(/timed out/);
    expect(JSON.parse(readFileSync(stage, "utf8"))).toEqual({ ...receipt, transaction });
    expect(existsSync(published)).toBe(false);
    expect(adapters.referenceWitness).not.toHaveBeenCalled();
    await publish();
    expect(restore).toHaveBeenCalledExactlyOnceWith(transaction);
    expect(adapters.waitForTx).toHaveBeenLastCalledWith(expect.anything(), deliveryHash, "keeper-address");
    expect(adapters.referenceWitness).toHaveBeenCalledExactlyOnceWith(script);
    expect(JSON.parse(readFileSync(published, "utf8"))).toEqual(receipt);
    expect(existsSync(stage)).toBe(false);
    await publish();
    expect(adapters.referenceWitness).toHaveBeenCalledTimes(2);
    expect(adapters.buildReference).toHaveBeenCalledTimes(1);
    expect(built.sign).toHaveBeenCalledExactlyOnceWith({ partial: false });
    expect(built.submit).toHaveBeenCalledTimes(2);
  });

  it("passes the pinned script to observations and never replaces a reference that fails verification", async () => {
    writeFileSync(published, JSON.stringify(receipt));
    adapters.referenceWitness.mockRejectedValueOnce(new Error("validator mismatch"));
    await expect(publish()).rejects.toThrow(/validator mismatch/);
    expect(adapters.buildReference).not.toHaveBeenCalled();
    adapters.observe.mockRejectedValueOnce(new Error("validator mismatch"));
    await expect(runNativeCommand("feed-observe", [file], env)).rejects.toThrow(/validator mismatch/);
    expect(adapters.observe).toHaveBeenCalledExactlyOnceWith(undefined, state(consumedHash, 2_000), script);
    expect(JSON.parse(readFileSync(published, "utf8"))).toEqual(receipt);
  });

  it.each([{ unit: "other" }, { txHash: "invalid" }, { outputIndex: -1 }, { outputIndex: 0.5 }])(
    "refuses a malformed or unrelated receipt %j without falling back to an attached script", async (invalid) => {
      writeFileSync(published, JSON.stringify({ ...receipt, ...invalid }));
      await expect(publish()).rejects.toThrow(/does not identify/);
      await expect(runNativeCommand("feed-observe", [file], env)).rejects.toThrow(/does not identify/);
      expect(adapters.observe).not.toHaveBeenCalled();
      expect(adapters.buildReference).not.toHaveBeenCalled();
    },
  );

  it.each([{ txHash: alternateHash, signedTx: transaction.signedTx }, { txHash: deliveryHash, signedTx: undefined }])(
    "keeps an unverifiable staged transaction for inspection without submitting it", async (invalid) => {
      const saved = JSON.stringify({ ...receipt, transaction });
      writeFileSync(stage, saved);
      const submit = vi.fn();
      vi.spyOn(TxBuilder.prototype, "restore").mockResolvedValue({ ...invalid, submit } as unknown as BuiltTx);
      await expect(publish()).rejects.toThrow(/staged reference transaction is invalid/);
      expect(submit).not.toHaveBeenCalled();
      expect(adapters.buildReference).not.toHaveBeenCalled();
      expect(readFileSync(stage, "utf8")).toBe(saved);
      expect(existsSync(published)).toBe(false);
    },
  );

  it.each([{ outputIndex: 0 }, { address: "other" }, { script: { ...referenceOutput.script, hash: alternateHash } }])(
    "rejects a restored script with an unrelated output %j before submission", async (invalid) => {
      writeFileSync(stage, JSON.stringify({ ...receipt, transaction }));
      const submit = vi.fn();
      vi.spyOn(TxBuilder.prototype, "restore").mockResolvedValue({
        ...transaction, txHash: deliveryHash, outputs: [{ ...referenceOutput, ...invalid }], submit,
      } as unknown as BuiltTx);
      await expect(publish()).rejects.toThrow(/staged output/);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it("waits for a staged reference before signing another observation", async () => {
    writeFileSync(stage, JSON.stringify({ ...receipt, transaction }));
    await expect(runNativeCommand("feed-observe", [file], env)).rejects.toThrow(/Resume feed-reference/);
    expect(adapters.observe).not.toHaveBeenCalled();
  });

  it("leaves an in-flight observation alone before building or signing a reference", async () => {
    const pending = `${file}.pending.json`;
    writeFileSync(pending, "signed observation");
    await expect(publish()).rejects.toThrow(/pending feed transaction/);
    expect(adapters.buildReference).not.toHaveBeenCalled();
    expect(readFileSync(pending, "utf8")).toBe("signed observation");
    expect(existsSync(stage)).toBe(false);
  });
});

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

it("only releases a pending input after the tip crosses expiry and the same output is still unspent", async () => {
  const original = state(consumedHash, 2_000);
  const findCurrent = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(state(alternateHash, 2_000)).mockResolvedValueOnce(original);
  let time = 59;
  const get = vi.fn(async () => ({ slot: time, time }));
  const delivery = { txHash: deliveryHash, reference,
    check: vi.fn(async () => ({ state: "pending" as const, validUntilMs: 60_000 })) };
  const check = () => checkNativeDelivery({ findCurrent }, { get }, delivery);
  expect(await check()).toMatchObject({ state: "pending" });
  time = 60;
  expect(await check()).toMatchObject({ state: "pending" });
  expect(await check()).toMatchObject({ state: "pending" });
  expect(await check()).toEqual({ state: "expired" });
  expect(get).toHaveBeenCalledBefore(findCurrent);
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
