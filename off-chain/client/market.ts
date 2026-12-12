import { displayPrice, PRICE_SCALE } from "../src/price-scale.js";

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

export function roundedUnits(raw: bigint, decimals: number, precision = 2) {
  if (decimals <= precision) return units(raw, decimals, decimals);
  const step = 10n ** BigInt(decimals - precision);
  const rounded = (raw + (raw < 0n ? -step : step) / 2n) / step;
  return rounded === 0n ? units(raw, decimals, decimals) : units(rounded, precision, precision);
}

const pricePlaces = (base: number, quote: number) => PRICE_SCALE.toString().length - 1 + quote - base;
const compact = new Intl.NumberFormat("en-US", { notation: "compact" });

export function priceExponent(raw: bigint | null | undefined, baseDecimals: number, quoteDecimals = 6) {
  if (!raw || raw < 0n) return 0;
  const exponent = raw.toString().length - 1 - pricePlaces(baseDecimals, quoteDecimals);
  return exponent < -3 || exponent >= 6 ? exponent : 0;
}

export function priceUnit(base: string, quote: string, exponent = 0) {
  if (exponent === 0) return `${quote} per ${base}`;
  const size = compact.format(10n ** BigInt(Math.abs(exponent)));
  return exponent < 0 ? `${quote} per ${size} ${base}` : `${size} ${quote} per ${base}`;
}

export function exactPrice(raw: bigint, baseDecimals: number, quoteDecimals = 6, exponent = 0) {
  const decimals = pricePlaces(baseDecimals, quoteDecimals) + exponent;
  return decimals < 0 ? units(raw * 10n ** BigInt(-decimals), 0) : units(raw, decimals, decimals);
}

export function markText(raw: bigint | null | undefined, decimals: number, quoteDecimals = 6, exponent = 0) {
  if (raw == null) return "—";
  if (exponent !== 0) return roundedUnits(raw, pricePlaces(decimals, quoteDecimals) + exponent, 6);
  const price = displayPrice(raw, decimals, quoteDecimals);
  return price.toLocaleString("en-US", price > 0 && price < 0.001
    ? { maximumSignificantDigits: 9 }
    : { maximumFractionDigits: 8, minimumFractionDigits: 2 });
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
