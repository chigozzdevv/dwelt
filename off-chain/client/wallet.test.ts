import { pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { expect, it } from "vitest";
import { sameWalletAccount, walletAccount } from "./market";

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
