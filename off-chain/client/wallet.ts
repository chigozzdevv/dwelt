import type { BrowserWallet } from "@meshsdk/core";

type WalletAddresses = Pick<BrowserWallet, "getChangeAddress" | "getUsedAddresses" | "getUnusedAddresses">;

export async function walletAccount(wallet: WalletAddresses) {
  const { deserializeAddress } = await import("./lending-client");
  const [address, used, unused] = await Promise.all([
    wallet.getChangeAddress(), wallet.getUsedAddresses(), wallet.getUnusedAddresses(),
  ]);
  const paymentKey = deserializeAddress(address).pubKeyHash;
  if (!paymentKey) throw new Error("This wallet does not expose a payment key address.");
  const keys = new Set([paymentKey]);
  for (const candidate of new Set([...used, ...unused])) {
    const key = deserializeAddress(candidate).pubKeyHash;
    if (key) keys.add(key);
  }
  return { address, paymentKey, paymentKeys: [...keys] };
}

export function sameWalletAccount(connected: readonly string[], current: readonly string[]) {
  return connected.some(key => current.includes(key));
}

export async function enableWallet(name: string) {
  const { BrowserWallet } = await import("./lending-client");
  const wallet = await BrowserWallet.enable(name);
  if (await wallet.getNetworkId() !== 0) throw new Error("Switch your wallet to the demo testnet.");
  return { wallet, ...await walletAccount(wallet) };
}

export type Session = Awaited<ReturnType<typeof enableWallet>>;
export async function wallets() {
  const { BrowserWallet } = await import("./lending-client");
  return BrowserWallet.getInstalledWallets();
}
