import { displayPrice } from "../src/price-scale.js";

export type DemoNetwork = "preprod" | "preview" | "devnet";

export const ada = (value: string) => amount(value, 6);

export function amount(value: string, decimals: number): bigint | null {
  const text = value.trim();
  if (!/^(?:\d{1,20}|\d{1,3}(?:,\d{3}){1,6})?(?:\.\d+)?$/.test(text) || !text) return null;
  const [whole, fraction = ""] = text.replaceAll(",", "").split(".");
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

export function formatPrice(price: number) {
  return price.toLocaleString("en-US", price > 0 && price < 0.001
    ? { maximumSignificantDigits: 9 }
    : { maximumFractionDigits: 8, minimumFractionDigits: 2 });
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
