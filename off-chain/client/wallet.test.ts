import { pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";
import { amount, markText, units } from "./market";
import { enableWallet, rememberWallet, restoreWallet, sameWalletAccount, savedWallet, walletAccount, walletMessage, wallets } from "./wallet";
import { loanToValue } from "./lending-market";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const connection = {
  getNetworkId: async () => 0,
  getChangeAddress: async () => "60" + "aa".repeat(28),
  getUsedAddresses: async () => [],
  getUnusedAddresses: async () => [],
};

async function injected(enable: () => Promise<unknown>, isEnabled?: () => Promise<boolean>) {
  vi.stubGlobal("window", { cardano: {
    get broken() { throw new Error("Unloaded extension"); },
    other: { name: "No connector" },
    test: { name: "Test wallet", enable, isEnabled },
  } });
  const options = await wallets();
  expect(options.map(option => option.id)).toEqual(["test"]);
  return options[0];
}

function savedExtension() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  rememberWallet("test");
  return values;
}

it("remembers only the extension, reads the current account on reload and forgets it on disconnect", async () => {
  const values = savedExtension();
  const enable = vi.fn(async () => ({ ...connection, getChangeAddress: async () => "60" + "bb".repeat(28) }));
  await injected(enable, async () => true);
  const signal = new AbortController().signal;
  await expect(restoreWallet(savedWallet()!, signal)).resolves.toMatchObject({ id: "test", paymentKey: "bb".repeat(28) });
  expect([...values.values()]).toEqual(["test"]);
  rememberWallet(null);
  expect(savedWallet()).toBeNull();
  await expect(restoreWallet("test", signal)).resolves.toBeNull();
  expect(enable).toHaveBeenCalledOnce();
});

it("waits for a late wallet extension and checks its network again", async () => {
  savedExtension();
  vi.stubGlobal("window", {});
  vi.useFakeTimers();
  const waiting = expect(restoreWallet("test", new AbortController().signal)).rejects.toThrow("Preprod");
  await vi.advanceTimersByTimeAsync(200);
  await injected(async () => ({ ...connection, getNetworkId: async () => 1 }), async () => true);
  await vi.advanceTimersByTimeAsync(400);
  await waiting;
});

it("never prompts during restoration if permission is missing, revoked or times out", async () => {
  savedExtension();
  const enable = vi.fn(async () => connection);
  const restore = () => restoreWallet("test", new AbortController().signal);
  await injected(enable);
  await expect(restore()).resolves.toBeNull();
  await injected(enable, async () => false);
  await expect(restore()).rejects.toThrow("revoked");
  await injected(enable, () => new Promise(() => {}));
  vi.useFakeTimers();
  const waiting = expect(restore()).rejects.toThrow("permission check timed out");
  await vi.advanceTimersByTimeAsync(3000);
  await waiting;
  expect(enable).not.toHaveBeenCalled();
});

it("requests access during the click and decodes a testnet account through Mesh", async () => {
  const enable = vi.fn(async () => connection);
  const option = await injected(enable);
  const approved = vi.fn();
  const session = enableWallet(option, new AbortController().signal, approved);
  expect(enable).toHaveBeenCalledOnce();
  expect((await session).paymentKey).toBe("aa".repeat(28));
  expect(approved).toHaveBeenCalledOnce();
});

it("keeps extension details private on connection and account lookup failures", async () => {
  const error = { code: -2, info: "internal extension detail" };
  const option = await injected(async () => { throw error; });
  const signal = new AbortController().signal;
  await expect(enableWallet(option, signal)).rejects.toThrow("Couldn’t connect to your wallet. Try again.");
  const broken = await injected(async () => ({ ...connection, getNetworkId: async () => { throw error; } }));
  expect(await enableWallet(broken, signal).catch(walletMessage)).toBe("Couldn’t connect to your wallet. Try again.");
});

it("expires an unresponsive extension and lets another attempt connect", async () => {
  const option = await injected(vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(connection));
  vi.useFakeTimers();
  const signal = new AbortController().signal;
  const first = expect(enableWallet(option, signal, vi.fn())).rejects.toThrow("No response");
  await vi.advanceTimersByTimeAsync(45_000);
  await first;
  await expect(enableWallet(option, signal, vi.fn())).resolves.toMatchObject({ paymentKey: "aa".repeat(28) });
});

it("ignores late approvals after closing the picker", async () => {
  let finish!: (value: unknown) => void;
  const option = await injected(() => new Promise(resolve => { finish = resolve; }));
  const abort = new AbortController();
  const approved = vi.fn();
  const attempt = enableWallet(option, abort.signal, approved);
  abort.abort();
  finish(connection);
  await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
  expect(approved).not.toHaveBeenCalled();
});

it("distinguishes refusal, mainnet and a stalled address lookup", async () => {
  const signal = new AbortController().signal;
  const refusal = await injected(async () => { throw { code: -3 }; });
  await expect(enableWallet(refusal, signal, vi.fn())).rejects.toThrow("declined");
  const mainnet = await injected(async () => ({ ...connection, getNetworkId: async () => 1 }));
  await expect(enableWallet(mainnet, signal, vi.fn())).rejects.toThrow("Preprod");
  const stalled = await injected(async () => ({ ...connection, getChangeAddress: () => new Promise(() => {}) }));
  vi.useFakeTimers();
  const result = expect(enableWallet(stalled, signal, vi.fn())).rejects.toThrow("account details");
  await vi.advanceTimersByTimeAsync(12_000);
  await result;
});

it("retains positions when change rotates within an account and refuses a different account", async () => {
  const old = "aa".repeat(28), next = "bb".repeat(28), stranger = "cc".repeat(28);
  const address = (key: string) => serializeAddressObj(pubKeyAddress(key, "dd".repeat(28)), 0);
  const account = async (change: string, used: string[], unused: string[]) => walletAccount({
    getChangeAddress: async () => address(change),
    getUsedAddresses: async () => used.map(address),
    getUnusedAddresses: async () => unused.map(address),
  });
  const initial = await account(old, [], [old, next]);
  const rotated = await account(next, [old, old], [next]);
  const other = await account(stranger, [stranger], []);
  expect(rotated.paymentKey).toBe(next);
  expect(rotated.paymentKeys).toEqual([next, old]);
  expect(sameWalletAccount(initial.paymentKeys, rotated.paymentKeys)).toBe(true);
  expect(sameWalletAccount(initial.paymentKeys, other.paymentKeys)).toBe(false);
});

it("round-trips displayed wallet balances without rounding collateral or accepting malformed amounts", () => {
  for (const [raw, decimals] of [[1_500_000_000_000_001n, 0], [1_234_000_001n, 6]] as const) {
    expect(amount(units(raw, decimals), decimals)).toBe(raw);
  }
  for (const invalid of ["0", "-1", "1.5", "1,5", "1,,000", "1e3", "nan"]) expect(amount(invalid, 0)).toBeNull();
  expect(amount("0.0000001", 6)).toBeNull();
  expect(amount(".5", 6)).toBe(500_000n);
});

it("retains small native price moves and computes LTV before rounding collateral to lovelace", () => {
  expect(markText(11_769_848_025n, 0)).toBe("0.000000011769848");
  expect(markText(11_769_812_962n, 0)).toBe("0.000000011769813");
  expect(loanToValue(3n, 1_500_000_000_000n, 2n)).toBe("44.44%");
});
