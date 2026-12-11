import { BlockfrostProvider, BrowserWallet, deserializeAddress, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { DweltMarket, PRICE_SCALE, fxReportStatus, resolveDevnetNetwork, settlePosition, type MarketDeployment, type Position, type PriceReading } from "../src/index.js";

export type DemoNetwork = "preprod" | "preview" | "devnet";

export interface DemoConfig {
  network: DemoNetwork;
  kind: "blockfrost" | "yaci";
  connected: boolean;
  deployment: MarketDeployment | null;
}

export type RunAction = (action: (market: DweltMarket) => Promise<BuiltTx>, label: string) => void;
export type MarketView = ReturnType<typeof marketView>;

export function marketView(deployment?: MarketDeployment | null) {
  const usd = deployment?.usd;
  const direct = deployment?.kind === "direct";
  const native = !direct && deployment?.feedVersion === "native";
  const pool = direct ? undefined : deployment;
  const base = usd ? "ADA" : deployment?.baseSymbol ?? "";
  const quote = usd ? "USD" : "ADA";
  return { base, quote, usd, direct, native, pair: base ? `${base}/${quote}` : "Market unavailable",
    decimals: usd ? 6 : deployment?.baseDecimals ?? 6,
    windowMs: pool?.windowMs ?? 60_000, maxStalenessMs: pool?.maxStalenessMs ?? 0,
    fxMaxAgeMs: pool?.usd?.fx.maxAgeMs ?? 0 };
}

export function readingAt(view: MarketView, reading: PriceReading | null, now: number): PriceReading | null {
  if (!reading) return null;
  const time = BigInt(now);
  if (reading.kind === "direct") {
    if (reading.status !== "live" || !reading.feed || time < reading.feed.expiresAtMs) return reading;
    return { ...reading, mark: null, status: time >= reading.feed.reportedExpiresAtMs ? "expired" : "stale" };
  }
  const maxAge = BigInt(view.maxStalenessMs);
  const poolExpired = time - reading.lastObservationMs > maxAge ||
    (reading.changedAfter != null && reading.changedAfter > 0n && time - reading.changedAfter > maxAge);
  const status = reading.status === "live" && poolExpired ? "stale" : reading.status;
  let usd = reading.usd;
  if (view.usd && usd?.status === "live" && usd.stableUsdMicros != null && usd.observedAtMs != null && usd.expiresAtMs != null) {
    const fx = fxReportStatus({ stableUsdMicros: usd.stableUsdMicros, observedAtMs: usd.observedAtMs, expiresAtMs: usd.expiresAtMs }, view.fxMaxAgeMs, time);
    if (fx !== "live") usd = { ...usd, status: fx, twap: null, confirmed: null, spot: null };
  }
  return status === reading.status && usd === reading.usd ? reading : { ...reading, status, usd };
}

export function activeMark(view: MarketView, reading: PriceReading | null) {
  if (reading?.kind === "direct") return reading.status === "live" ? reading.mark : null;
  if (!view.usd) return reading?.status === "live" ? reading.twap : null;
  return reading?.status === "live" && reading.usd?.status === "live" ? reading.usd.twap : null;
}

export function isLive(view: MarketView, reading: PriceReading | null) {
  return reading?.status === "live" && activeMark(view, reading) !== null;
}

export function outageDeadline(view: MarketView, reading: PriceReading | null) {
  if (!view.usd || !reading) return null;
  if (reading.kind === "direct") return reading.feed ? reading.feed.expiresAtMs + BigInt(view.usd.outageMs) : null;
  let earliest = reading.lastObservationUpperMs;
  if (reading.changedAfter && reading.changedAfter < earliest) earliest = reading.changedAfter;
  const fxExpiry = reading.usd?.expiresAtMs;
  if (fxExpiry != null && fxExpiry < earliest) earliest = fxExpiry;
  return earliest + BigInt(view.usd.outageMs);
}

export function timestamp(ms: bigint | null | undefined) {
  if (ms == null) return "—";
  return new Date(Number(ms)).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
}

export async function connectMarket(config: DemoConfig, wallet?: BrowserWallet) {
  if (!config.connected) throw new Error("Configure a Cardano provider in .env.local.");
  if (!config.deployment) throw new Error("Deploy the demo market to load live prices and positions.");

  const url = new URL("/api/demo/chain/", window.location.origin).href;
  const provider = config.kind === "yaci" ? new YaciProvider(url) : new BlockfrostProvider(url);
  const network = config.network === "devnet" ? await resolveDevnetNetwork(provider) : config.network;
  const market = new DweltMarket({ provider, network, wallet, deployment: config.deployment });
  return { market, provider, network: config.network };
}

export async function getConfig(): Promise<DemoConfig> {
  const selected = new URLSearchParams(window.location.search).get("market");
  const suffix = selected === "pool" || selected === "direct" ? `?market=${selected}` : "";
  const response = await fetch(`/api/demo/config${suffix}`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new Error(body?.message ?? "Could not read the demo configuration.");
  }
  return response.json();
}

export async function enableWallet(name: string) {
  const wallet = await BrowserWallet.enable(name);
  if (await wallet.getNetworkId() !== 0) throw new Error("Switch your wallet to the demo testnet.");
  const address = await wallet.getChangeAddress();
  const paymentKey = deserializeAddress(address).pubKeyHash;
  if (!paymentKey) throw new Error("This wallet does not expose a payment key address.");
  return { wallet, address, paymentKey };
}

export type Session = Awaited<ReturnType<typeof enableWallet>>;
export type MarketConnection = Awaited<ReturnType<typeof connectMarket>>;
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

export function leverageText(size: bigint | null, entryPrice: bigint | null, margin: bigint | null) {
  if (!size || !entryPrice || !margin) return "—";
  const exposure = size * entryPrice * 100n;
  const collateral = margin * PRICE_SCALE;
  if (exposure < collateral) return "<0.01×";
  const hundredths = (exposure + collateral / 2n) / collateral;
  return `${units(hundredths, 2)}×`;
}

export function payoutLimits(position: Pick<Position, "side" | "size" | "margin" | "reserve" | "entryPrice">, usd: boolean) {
  // At this upper mark, integer P&L has reached its limit for either direction.
  const upper = usd ? position.size * position.entryPrice + 1n : position.entryPrice + (position.reserve + position.margin) * PRICE_SCALE;
  const lowPnl = settlePosition(position, 1n, usd ? "usd" : undefined).pnl;
  const highPnl = settlePosition(position, upper, usd ? "usd" : undefined).pnl;
  return position.side === "long" ? { profit: highPnl, loss: -lowPnl } : { profit: lowPnl, loss: -highPnl };
}

export function share(id: { txHash: string; outputIndex: number }) {
  return `${id.txHash}#${id.outputIndex}`;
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
