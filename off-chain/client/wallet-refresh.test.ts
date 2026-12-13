import { afterEach, expect, it, vi } from "vitest";
import { connectMarket, type Connection } from "./lending-client";
import { watchWallet } from "./wallet-refresh";
import { rememberWallet, savedWallet, type Session } from "./wallet";

vi.mock("./lending-client", async original => ({
  ...await original<typeof import("./lending-client")>(), connectMarket: vi.fn(),
}));

const key = "aa".repeat(28);
const other = "bb".repeat(28);
const session = { id: "lace", paymentKey: key, paymentKeys: [key] } as Session;
const funds = { key, keys: [key], lovelace: 5_000_000n, collateral: 100n };
const connection = (walletBalances: () => Promise<typeof funds>) =>
  ({ market: { walletBalances }, config: { network: "preprod" } }) as Connection;

function setup() {
  vi.useFakeTimers();
  const tab = Object.assign(new EventTarget(), { hidden: false });
  const api = {
    getChangeAddress: vi.fn(async () => "60" + key), getNetworkId: async () => 0,
    getUsedAddresses: async () => [], getUnusedAddresses: async () => [],
  };
  const lace = { isEnabled: vi.fn(async () => true), enable: vi.fn(async () => api) };
  const browser = Object.assign(new EventTarget(), { setTimeout, clearTimeout, cardano: { lace } });
  vi.stubGlobal("document", tab);
  vi.stubGlobal("window", browser);
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  rememberWallet("lace");
  const read = vi.fn(async () => funds);
  const publish = vi.fn();
  const onSession = vi.fn();
  function hide(hidden: boolean) {
    tab.hidden = hidden;
    tab.dispatchEvent(new Event("visibilitychange"));
  }
  const start = () => watchWallet(session, connection(read), publish, onSession);
  return { api, lace, browser, read, publish, onSession, hide, start };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("discards an idle read and checks again on return without overlapping focus or online events", async () => {
  const { read, publish, hide, start, browser } = setup();
  const old = Promise.withResolvers<typeof funds>();
  read.mockReturnValueOnce(old.promise);
  const stop = start();
  hide(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledOnce();
  hide(false);
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(funds);
  old.resolve({ ...funds, collateral: 999n });
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
  browser.dispatchEvent(new Event("pageshow"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("withdraws spending access on the first transient failure and retries without a visible error", async () => {
  const { read, publish, start, lace } = setup();
  const stop = start();
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).toHaveBeenLastCalledWith(funds);
  read.mockRejectedValueOnce({ code: "WALLET_FAILED", details: { walletCode: -2 } });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(publish).toHaveBeenLastCalledWith();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(publish).toHaveBeenLastCalledWith(funds);
  expect(lace.enable).not.toHaveBeenCalled();
  stop();
});

it("retries a hung wallet and ignores its late result", async () => {
  const { read, publish, start } = setup();
  const slow = Promise.withResolvers<typeof funds>();
  read.mockReturnValueOnce(slow.promise);
  const stop = start();
  await vi.advanceTimersByTimeAsync(13_001);
  expect(publish).toHaveBeenLastCalledWith(funds);
  slow.resolve({ ...funds, keys: [other] });
  await vi.advanceTimersByTimeAsync(10);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
});

it("ignores a pre-sleep balance even if the extension answers before the overdue timeout fires", async () => {
  const { read, publish, start } = setup();
  const old = Promise.withResolvers<typeof funds>();
  read.mockReturnValueOnce(old.promise);
  const stop = start();
  vi.setSystemTime(Date.now() + 60_000);
  old.resolve({ ...funds, collateral: 999n });
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).toHaveBeenLastCalledWith();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
});

it("recovers on the second retry without a warning or reopening the connector", async () => {
  const { read, publish, start, lace, browser } = setup();
  read.mockRejectedValueOnce({ code: -2 }).mockRejectedValueOnce({ code: -2 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(100);
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("pageshow"));
  await vi.advanceTimersByTimeAsync(900);
  browser.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(2_999);
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith();
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).toHaveBeenLastCalledWith(funds);
  expect(publish).not.toHaveBeenCalledWith(undefined, expect.any(String));
  expect(lace.isEnabled).not.toHaveBeenCalled();
  stop();
});

it("stops the silent retries immediately if access is denied during a retry", async () => {
  const { read, onSession, start, lace } = setup();
  read.mockRejectedValueOnce({ code: -2 }).mockRejectedValueOnce({ code: -3 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onSession).toHaveBeenCalledWith({ session: null, error: expect.stringMatching(/denied/) });
  expect(savedWallet()).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(lace.isEnabled).not.toHaveBeenCalled();
  stop();
});

it("only reports timeouts after silent retries and the permission check fail, then keeps trying", async () => {
  const { read, publish, start, lace } = setup();
  const stalled = new Promise<typeof funds>(() => {});
  read.mockReturnValueOnce(stalled).mockReturnValueOnce(stalled).mockReturnValueOnce(stalled);
  lace.isEnabled.mockImplementationOnce(() => new Promise(() => {}));
  const stop = start();
  await vi.advanceTimersByTimeAsync(24_100);
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalledWith(undefined, expect.any(String));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(publish).toHaveBeenLastCalledWith(undefined, "Wallet took too long to respond. Retrying…");
  expect(lace.enable).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
});

it("reopens a previously authorized connector only after verifying the same account and fresh balances", async () => {
  const { read, start, onSession, lace, publish } = setup();
  read.mockRejectedValue({ code: -2 });
  const fresh = Promise.withResolvers<typeof funds>();
  vi.mocked(connectMarket).mockResolvedValue(connection(() => fresh.promise));
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_010);
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  expect(lace.enable).toHaveBeenCalledOnce();
  expect(onSession).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalledWith(undefined, expect.any(String));
  fresh.resolve(funds);
  await vi.advanceTimersByTimeAsync(1);
  expect(onSession).toHaveBeenCalledWith({ session: expect.objectContaining({ id: "lace", paymentKeys: [key] }) });
  expect(publish).not.toHaveBeenCalledWith(undefined, expect.any(String));
  stop();
});

it("stops using the old connector when the extension revokes its grant", async () => {
  const { read, start, lace, onSession, hide } = setup();
  lace.isEnabled.mockResolvedValue(false);
  read.mockRejectedValue({ code: -2 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_020);
  expect(onSession).toHaveBeenCalledWith({ session: null, error: expect.stringMatching(/revoked/) });
  expect(savedWallet()).toBeNull();
  read.mockResolvedValue(funds);
  hide(true);
  hide(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(lace.enable).not.toHaveBeenCalled();
  stop();
});

it("never requests new permission in the background and sanitizes persistent failures", async () => {
  const { read, publish, start, lace, onSession } = setup();
  lace.isEnabled.mockRejectedValue({ code: -2 });
  read.mockRejectedValue(new Error("private extension details"));
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_020);
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  expect(lace.enable).not.toHaveBeenCalled();
  expect(onSession).not.toHaveBeenCalled();
  expect(publish).toHaveBeenLastCalledWith(undefined, "Couldn’t read wallet balances. Retrying…");
  read.mockResolvedValue(funds);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
});

it("gives a returning tab fresh retries without repeatedly reopening the extension", async () => {
  const { read, start, hide, publish, lace } = setup();
  lace.isEnabled.mockRejectedValue({ code: -2 });
  read.mockRejectedValue({ code: -2 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_050);
  expect(publish).toHaveBeenLastCalledWith(undefined, expect.stringMatching(/Retrying/));
  hide(true);
  publish.mockClear();
  read.mockRejectedValueOnce({ code: -2 }).mockResolvedValue(funds);
  hide(false);
  await vi.advanceTimersByTimeAsync(1_010);
  expect(publish).toHaveBeenLastCalledWith(funds);
  expect(publish).not.toHaveBeenCalledWith(undefined, expect.any(String));
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  stop();
});

it("cancels recovery if a market is closed while the wallet checks permission", async () => {
  const { read, publish, start, lace, onSession } = setup();
  const permission = Promise.withResolvers<boolean>();
  lace.isEnabled.mockReturnValueOnce(permission.promise);
  read.mockRejectedValue({ code: -2 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_020);
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  stop();
  publish.mockClear();
  permission.resolve(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lace.enable).not.toHaveBeenCalled();
  expect(onSession).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("backs off repeated failures and keeps retrying when the permission check times out", async () => {
  const { read, publish, start, lace } = setup();
  lace.isEnabled.mockImplementationOnce(() => new Promise(() => {}));
  read.mockRejectedValue({ code: -2 });
  const stop = start();
  await vi.advanceTimersByTimeAsync(7_010);
  expect(publish).toHaveBeenLastCalledWith(undefined, "Couldn’t read wallet balances. Retrying…");
  await vi.advanceTimersByTimeAsync(14_000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(lace.isEnabled).toHaveBeenCalledOnce();
  expect(lace.enable).not.toHaveBeenCalled();
  read.mockResolvedValue(funds);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(publish).toHaveBeenLastCalledWith(funds);
  stop();
});

it.each([
  [{ code: "WALLET_FAILED", details: { walletCode: -3 } }, /denied/],
  [{ code: "WALLET_FAILED", cause: new Error('{"code":-3,"info":"access refused"}') }, /denied/],
  [{ code: "WALLET_FAILED", cause: { code: -4 } }, /account changed/],
  [{ code: "NETWORK_MISMATCH" }, /Preprod/],
] as const)("requires an explicit reconnect for access and network errors %j", async (error, reason) => {
  const { read, onSession, start, lace, browser } = setup();
  read.mockRejectedValue(error);
  const stop = start();
  await vi.advanceTimersByTimeAsync(30_000);
  browser.dispatchEvent(new Event("focus"));
  expect(onSession).toHaveBeenCalledWith({ session: null, error: expect.stringMatching(reason) });
  expect(savedWallet()).toBeNull();
  expect(read).toHaveBeenCalledOnce();
  expect(lace.enable).not.toHaveBeenCalled();
  stop();
});

it("preserves a newer wallet choice when an older session loses access", async () => {
  const { read, start, onSession } = setup();
  read.mockRejectedValueOnce({ code: -3 });
  const stop = start();
  rememberWallet("typhon");
  await vi.advanceTimersByTimeAsync(1);
  expect(onSession).toHaveBeenCalledWith({ session: null, error: expect.stringMatching(/denied/) });
  expect(savedWallet()).toBe("typhon");
  stop();
});

it.each(["read", "renewal", "verification"])("rejects a different account at %s", async stage => {
  const { read, start, api, onSession } = setup();
  const wrong = { ...funds, key: other, keys: [other] };
  if (stage === "read") read.mockResolvedValue(wrong);
  else read.mockRejectedValue({ code: -2 });
  if (stage === "renewal") api.getChangeAddress.mockResolvedValue("60" + other);
  vi.mocked(connectMarket).mockResolvedValue(connection(async () => wrong));
  const stop = start();
  await vi.advanceTimersByTimeAsync(4_050);
  expect(onSession).toHaveBeenCalledWith({ session: null, error: expect.stringMatching(/account changed/) });
  expect(savedWallet()).toBeNull();
  stop();
});
