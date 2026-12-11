import { KoiosProvider } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";

import { KoiosPreprodProvider } from "./koios-provider.js";
import { loadEnv } from "./node.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

it("allows explicit Koios access on Preprod with a blank local indexer", () => {
  vi.stubEnv("INDEXER_URL", "");
  vi.stubEnv("CARDANO_PROVIDER", "koios");
  vi.stubEnv("KOIOS_API_TOKEN", "");
  vi.stubEnv("CARDANO_NETWORK", "preprod");
  expect(loadEnv([], false)).toMatchObject({ ok: true, env: { provider: { kind: "koios" } } });

  vi.stubEnv("CARDANO_NETWORK", "mainnet");
  expect(loadEnv([], false)).toMatchObject({ ok: false });
});
