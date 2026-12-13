import { KoiosProvider } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";

import { KoiosPreprodProvider } from "./koios-provider.js";
import { feedSources, providerFailure } from "./feed-failover.js";
import { createProvider, loadEnv, providerError, providerLookup, providerName, publicProvider } from "./node.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("only reuses recent DNS answers on a lookup failure for the same provider and address family", async () => {
  vi.useFakeTimers();
  const addresses = [{ address: "192.0.2.4", family: 4 }];
  const resolve = vi.fn().mockImplementationOnce((_, __, done) => done(null, addresses))
    .mockImplementation((_, __, done) => done({ code: "EAI_AGAIN" }));
  const lookup = providerLookup(resolve);
  const query = (host = "primary.test", family = 4) => new Promise((resolve, reject) => {
    lookup(host, { family, all: true }, (error, value) => error ? reject(error) : resolve(value));
  });
  await expect(query()).resolves.toEqual(addresses);
  await expect(query("other.test")).rejects.toMatchObject({ code: "EAI_AGAIN" });
  await expect(query("primary.test", 6)).rejects.toMatchObject({ code: "EAI_AGAIN" });
  vi.advanceTimersByTime(59_000);
  await expect(query()).resolves.toEqual(addresses);
  vi.advanceTimersByTime(1_000);
  await expect(query()).rejects.toMatchObject({ code: "EAI_AGAIN" });
});

it("preserves Demeter connection errors without exposing the provider URL", async () => {
  const signal = new AbortController().signal;
  const provider = createProvider({ kind: "blockfrost", url: "https://example.test/api/v0" }, signal);
  const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")!.value;
  expect(transport.defaults.httpsAgent.options).toMatchObject({ keepAlive: true, rejectUnauthorized: true });
  expect(transport.defaults.maxRedirects).toBe(0);
  transport.defaults.adapter = async (request: { signal: AbortSignal }) => {
    expect(request.signal).toBe(signal);
    throw { isAxiosError: true, code: "ENETUNREACH", request: {}, message: "private URL" };
  };
  const failure = await provider.fetchAddressUTxOs("addr_test").catch(error => error);
  expect(providerFailure(failure)).toBe("ENETUNREACH");
  expect(String(failure)).not.toContain("private URL");
});

it("uses alternate DNS for Koios after a lookup fails and returns to system DNS automatically", async () => {
  vi.useFakeTimers();
  vi.stubEnv("DWELT_CHAIN_DOH", "");
  const signal = new AbortController().signal;
  const transport = (p = new KoiosPreprodProvider(undefined, signal)) =>
    Object.getOwnPropertyDescriptor(p, "_axiosInstance")!.value;
  const provider = new KoiosPreprodProvider(undefined, signal);
  transport(provider).defaults.adapter = async (request: { signal: AbortSignal }) => {
    expect(request.signal).toBe(signal);
    throw { code: "ENOTFOUND" };
  };
  await expect(provider.fetchAddressUTxOs("addr_test")).rejects.toContain("ENOTFOUND");
  expect(transport().defaults.httpsAgent?.options.rejectUnauthorized).toBe(true);
  expect(transport().defaults.maxRedirects).toBe(0);
  vi.stubEnv("DWELT_CHAIN_DOH", "0");
  expect(transport().defaults.httpsAgent).toBeUndefined();
  vi.stubEnv("DWELT_CHAIN_DOH", "");
  vi.advanceTimersByTime(60_000);
  expect(transport().defaults.httpsAgent).toBeUndefined();
});

it("retries a failed Blockfrost address read on Koios but preserves an actual empty address", async () => {
  const primary = createProvider({ kind: "blockfrost", url: "https://example.test/api/v0" }, AbortSignal.timeout(8_000));
  const backup = new KoiosPreprodProvider();
  const transport = Object.getOwnPropertyDescriptor(primary, "_axiosInstance")!.value;
  const get = vi.spyOn(transport, "get").mockRejectedValueOnce({ status: 503 })
    .mockResolvedValueOnce({ status: 200, data: [] });
  const lookup = vi.spyOn(backup, "fetchAddressUTxOs").mockResolvedValue([]);
  const fromSource = feedSources(primary, backup);
  const read = () => fromSource(p => p.fetchAddressUTxOs("addr_test", "asset"));
  await expect(read()).resolves.toEqual([]);
  expect(lookup).toHaveBeenCalledWith("addr_test", "asset");
  await expect(read()).resolves.toEqual([]);
  expect(lookup).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledTimes(2);
});

it("discards partial address pages on errors and stops after the last short page", async () => {
  const provider = createProvider({ kind: "blockfrost", url: "https://example.test/api/v0" }, AbortSignal.timeout(8_000));
  const row = { address: "addr_test", tx_hash: "a".repeat(64), amount: [{ unit: "lovelace", quantity: "123" }] };
  const page = Array.from({ length: 100 }, (_, output_index) => ({ ...row, output_index }));
  const request = vi.spyOn(provider, "get").mockResolvedValueOnce(page).mockRejectedValueOnce({ code: "ETIMEDOUT" })
    .mockResolvedValueOnce(page).mockResolvedValueOnce([{ ...row, output_index: 100 }]);
  await expect(provider.fetchAddressUTxOs("addr_test")).rejects.toMatchObject({ code: "ETIMEDOUT" });
  const outputs = await provider.fetchAddressUTxOs("addr_test");
  expect(outputs).toHaveLength(101);
  expect(outputs[100]).toMatchObject({ input: { txHash: row.tx_hash, outputIndex: 100 }, output: { amount: row.amount } });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith("addresses/addr_test/utxos?count=100&page=2");
});

it("preserves the exact asset and requested page when loading its history", async () => {
  const policy = "a".repeat(56);
  const token = "4144";
  const latest = [{ tx_hash: "b".repeat(64) }];
  const request = vi.spyOn(KoiosProvider.prototype, "get").mockResolvedValue(latest);
  const provider = new KoiosPreprodProvider();

  await expect(provider.get(`assets/${policy}${token}/transactions?order=desc&count=60&page=6`)).resolves.toEqual(latest);
  expect(request).toHaveBeenCalledOnce();
  const url = new URL(request.mock.calls[0][0], "https://preprod.koios.rest/");
  expect(url.pathname).toBe("/asset_txs");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    _asset_policy: policy, _asset_name: token, _history: "true",
    order: "block_height.desc,tx_hash.desc", limit: "60", offset: "300",
  });
});

it("normalizes the Preprod tip time and slot for the ledger reader", async () => {
  const request = vi.spyOn(KoiosProvider.prototype, "get")
    .mockResolvedValue([{ abs_slot: 141291741, block_time: 1796974941 }]);
  await expect(new KoiosPreprodProvider().get("blocks/latest"))
    .resolves.toEqual({ slot: 141291741, time: 1796974941 });
  expect(request).toHaveBeenCalledWith("tip");
});

it("keeps address lookup errors distinct from an empty address", async () => {
  const request = vi.spyOn(KoiosProvider.prototype, "post")
    .mockRejectedValueOnce(new Error("Koios is unavailable"))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ utxo_set: [{
      tx_hash: "b".repeat(64), tx_index: 0, value: "4000000", inline_datum: { bytes: "d87980" },
      asset_list: [{ policy_id: "a".repeat(56), asset_name: "4144", quantity: "1" }],
    }] }]);
  const provider = new KoiosPreprodProvider();
  await expect(provider.fetchAddressUTxOs("addr_test")).rejects.toThrow("Koios is unavailable");
  await expect(provider.fetchAddressUTxOs("addr_test")).resolves.toEqual([]);
  await expect(provider.fetchAddressUTxOs("addr_test", "a".repeat(56) + "4144")).resolves.toMatchObject([
    { input: { outputIndex: 0 }, output: { plutusData: "d87980" } },
  ]);
  expect(request).toHaveBeenCalledWith("address_info", { _addresses: ["addr_test"] });
});

it("restricts the optional TLS transport to the official Koios Preprod hostname", async () => {
  vi.stubEnv("DWELT_CHAIN_DOH", "1");
  const provider = new KoiosPreprodProvider();
  const { defaults } = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")!.value;
  expect(defaults.maxRedirects).toBe(0);
  expect(defaults.httpsAgent.options.rejectUnauthorized).toBe(true);
  const rejected = await new Promise<NodeJS.ErrnoException>(resolve => {
    defaults.httpsAgent.options.lookup("example.com", { family: 4 }, resolve);
  });
  expect(rejected.code).toBe("ENOTFOUND");
});

it("keeps the local fixture wallet separate from the Preprod signer", () => {
  vi.stubEnv("CARDANO_NETWORK", "preprod");
  vi.stubEnv("CARDANO_PROVIDER", "demeter");
  vi.stubEnv("DEMETER_API_KEY", "test-port");
  vi.stubEnv("MNEMONIC", "public test wallet");
  vi.stubEnv("DEVNET_MNEMONIC", "local test wallet");
  vi.stubEnv("INDEXER_URL", "");
  expect(loadEnv([])).toMatchObject({ env: { mnemonic: ["public", "test", "wallet"] } });
  vi.stubEnv("INDEXER_URL", "http://localhost:8080");
  expect(loadEnv([])).toMatchObject({ env: { mnemonic: ["local", "test", "wallet"] } });
  expect(providerError("local test wallet / public test wallet")).toBe("[redacted] / [redacted]");
});

it("defaults to Demeter on Preprod for reads and keepers even with a direct Blockfrost project", () => {
  vi.stubEnv("INDEXER_URL", "");
  vi.stubEnv("CARDANO_NETWORK", "preprod");
  vi.stubEnv("CARDANO_PROVIDER", "");
  vi.stubEnv("DEMETER_API_KEY", "test-port");
  vi.stubEnv("BLOCKFROST_PROJECT_ID", "preprod-test");
  vi.stubEnv("MNEMONIC", "test");
  for (const wallet of [true, false]) {
    const result = loadEnv([], wallet);
    expect(result.ok && providerName(result.env.provider)).toBe("demeter");
  }
  expect(publicProvider("preprod", process.env)?.url).toBe("https://test-port.cardano-preprod.blockfrost-m1.dmtr.host/api/v0");
  vi.stubEnv("CARDANO_PROVIDER", "blockfrost");
  expect(publicProvider("preprod", process.env)?.projectId).toBe("preprod-test");
  vi.stubEnv("INDEXER_URL", "http://localhost:8080");
  expect(loadEnv([], false)).toMatchObject({ ok: true, env: { provider: { kind: "yaci" } } });
});

it("uses public Koios only for unconfigured Preprod reads and rejects broken credentials", () => {
  for (const key of ["INDEXER_URL", "CARDANO_PROVIDER", "CARDANO_NETWORK", "DEMETER_API_KEY", "BLOCKFROST_PROJECT_ID"]) {
    vi.stubEnv(key, "");
  }
  vi.stubEnv("MNEMONIC", "test");
  expect(loadEnv([], false, "preprod")).toMatchObject({ ok: true, env: { provider: { kind: "koios" } } });
  expect(loadEnv([], true, "preprod")).toMatchObject({ ok: false });
  vi.stubEnv("DEMETER_API_KEY", "invalid key");
  expect(loadEnv([], false, "preprod")).toMatchObject({ ok: false });
});

it("allows explicit Koios access on Preprod with a blank local indexer", () => {
  vi.stubEnv("INDEXER_URL", "");
  vi.stubEnv("DEMETER_API_KEY", "test-port");
  vi.stubEnv("CARDANO_PROVIDER", "koios");
  vi.stubEnv("KOIOS_API_TOKEN", "");
  vi.stubEnv("CARDANO_NETWORK", "preprod");
  expect(loadEnv([], false)).toMatchObject({ ok: true, env: { provider: { kind: "koios" } } });

  vi.stubEnv("CARDANO_NETWORK", "mainnet");
  expect(loadEnv([], false)).toMatchObject({ ok: false });
});
