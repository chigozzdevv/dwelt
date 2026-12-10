import { BlockfrostProvider, BrowserWallet, deserializeAddress, YaciProvider } from "@meshsdk/core";
import { DweltMarket, PRICE_SCALE, resolveDevnetNetwork, settlePosition, type MarketDeployment, type Position } from "../src/index.js";

export type DemoNetwork = "preprod" | "preview" | "devnet";

export interface DemoConfig {
  network: DemoNetwork;
  kind: "blockfrost" | "yaci";
  connected: boolean;
  deployment: MarketDeployment | null;
}

export async function connectMarket(config: DemoConfig, wallet?: BrowserWallet) {
  if (!config.connected) throw new Error("Configure a Cardano provider in .env.local.");
  if (!config.deployment) throw new Error("Deploy the demo market to load live prices and positions.");

  const url = new URL("/api/demo/chain/", window.location.origin).href;
  const provider = config.kind === "yaci" ? new YaciProvider(url) : new BlockfrostProvider(url);
  const network = config.network === "devnet" ? await resolveDevnetNetwork(provider) : config.network;
  const market = new DweltMarket({ provider, network, wallet, deployment: config.deployment });
  return { market, provider };
}

export async function getConfig(): Promise<DemoConfig> {
  const response = await fetch("/api/demo/config", { cache: "no-store" });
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

export function priceInAda(raw: bigint, decimals: number) {
  return Number(raw) * 10 ** (decimals - 6) / Number(PRICE_SCALE);
}

export function formatPrice(price: number) {
  return price.toLocaleString("en-US", { maximumFractionDigits: price > 0 && price < 0.001 ? 12 : 8, minimumFractionDigits: 2 });
}

export function markText(raw: bigint | null | undefined, decimals: number) {
  return raw === null || raw === undefined ? "—" : formatPrice(priceInAda(raw, decimals));
}

export function leverageText(size: bigint | null, entryPrice: bigint | null, margin: bigint | null) {
  if (!size || !entryPrice || !margin) return "—";
  const exposure = size * entryPrice * 100n;
  const collateral = margin * PRICE_SCALE;
  if (exposure < collateral) return "<0.01×";
  const hundredths = (exposure + collateral / 2n) / collateral;
  return `${units(hundredths, 2)}×`;
}

export function pnl(position: Position, price: bigint): bigint {
  return settlePosition(position, price).pnl;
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
