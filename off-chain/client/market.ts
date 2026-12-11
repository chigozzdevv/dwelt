import { BrowserWallet, deserializeAddress } from "@meshsdk/core";
import { PRICE_SCALE } from "../src/index.js";

export type DemoNetwork = "preprod" | "preview" | "devnet";

type WalletAddresses = Pick<BrowserWallet, "getChangeAddress" | "getUsedAddresses" | "getUnusedAddresses">;

export async function walletAccount(wallet: WalletAddresses) {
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
  const wallet = await BrowserWallet.enable(name);
  if (await wallet.getNetworkId() !== 0) throw new Error("Switch your wallet to the demo testnet.");
  return { wallet, ...await walletAccount(wallet) };
}

export type Session = Awaited<ReturnType<typeof enableWallet>>;
export const wallets = () => BrowserWallet.getInstalledWallets();

export const ada = (value: string) => amount(value, 6);

export function amount(value: string, decimals: number): bigint | null {
  if (!/^\d{0,14}(?:\.\d+)?$/.test(value) || !value) return null;
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) return null;
  const result = BigInt(`${whole || "0"}${fraction.padEnd(decimals, "0")}`);
  return result > 0n ? result : null;
}

export function units(value: bigint, decimals = 6, precision = 6) {
  const scale = 10n ** BigInt(decimals);
  const absolute = value < 0n ? -value : value;
  const fraction = (absolute % scale).toString().padStart(decimals, "0").slice(0, Math.min(precision, decimals)).replace(/0+$/, "");
  return `${value < 0n ? "−" : ""}${(absolute / scale).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

export function displayPrice(raw: bigint, decimals: number, quoteDecimals = 6) {
  return Number(raw) * 10 ** (decimals - quoteDecimals) / Number(PRICE_SCALE);
}

export function formatPrice(price: number) {
  return price.toLocaleString("en-US", { maximumFractionDigits: price > 0 && price < 0.001 ? 12 : 8, minimumFractionDigits: 2 });
}

export function markText(raw: bigint | null | undefined, decimals: number, quoteDecimals = 6) {
  return raw === null || raw === undefined ? "—" : formatPrice(displayPrice(raw, decimals, quoteDecimals));
}

export function shorten(value: string) {
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export function explorer(network: DemoNetwork | undefined, hash: string) {
  return network && network !== "devnet" ? `https://${network}.cardanoscan.io/transaction/${hash}` : null;
}

export function relativeTime(ms: bigint, now: number) {
  const seconds = Math.max(0, Math.round((now - Number(ms)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}
