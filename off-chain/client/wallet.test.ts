import { pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { expect, it } from "vitest";
import { amount, markText, units } from "./market";
import { sameWalletAccount, walletAccount } from "./wallet";
import { loanToValue } from "./lending-market";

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
