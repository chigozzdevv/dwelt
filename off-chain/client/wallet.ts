import type { BrowserWallet } from "@meshsdk/core";

type WalletAddresses = Pick<BrowserWallet, "getChangeAddress" | "getUsedAddresses" | "getUnusedAddresses">;

class WalletError extends Error {}

export function walletMessage(error: unknown, signing = false) {
  if (error instanceof WalletError) return error.message;
  const failure = error as { code?: unknown; details?: { walletCode?: unknown; reason?: unknown }; cause?: { code?: unknown } };
  const code = failure?.details?.walletCode ?? failure?.cause?.code ?? failure?.code;
  if (code === -4 || failure?.details?.reason === "accountChanged") return "Wallet account changed. Reconnect to continue.";
  if (signing && (failure?.code === "SIGN_DECLINED" || code === 2)) return "Signing cancelled. Nothing was submitted.";
  if (code === -3 || (!signing && error instanceof Error && /"code"\s*:\s*-3\b/.test(error.message))) {
    return signing ? "Wallet access was denied. Reconnect to continue." : "Wallet connection declined.";
  }
  if (code === "MISSING_SIGNATURES") return "Missing wallet signature. Check the selected account and try again.";
  return signing ? "Signing failed. Nothing was submitted." : "Couldn’t connect to your wallet. Try again.";
}

export async function walletAccount(wallet: WalletAddresses) {
  const { deserializeAddress } = await import("./lending-client");
  const [address, used, unused] = await Promise.all([
    wallet.getChangeAddress(), wallet.getUsedAddresses(), wallet.getUnusedAddresses(),
  ]);
  const paymentKey = deserializeAddress(address).pubKeyHash;
  if (!paymentKey) throw new WalletError("Select a payment account in your wallet.");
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

export type WalletOption = {
  id: string;
  name: string;
  icon?: string;
  isEnabled: () => Promise<boolean>;
  enable: () => Promise<BrowserWallet>;
};

export async function wallets(): Promise<WalletOption[]> {
  const { BrowserWallet } = await import("./lending-client");
  const injected = (window as Window & { cardano?: Record<string, unknown> }).cardano;
  if (!injected) return [];
  const options: WalletOption[] = [];
  for (const id of Object.keys(injected)) {
    try {
      const provider = injected[id] as { name?: string; icon?: string; enable?: unknown; isEnabled?: () => Promise<boolean> };
      if (typeof provider?.enable !== "function") continue;
      const name = id === "nufiSnap" ? "MetaMask" : provider.name || id;
      options.push({ id, name, icon: provider.icon,
        isEnabled: async () => (await provider.isEnabled?.()) === true,
        enable: () => BrowserWallet.enable(id) });
    } catch { continue; }
  }
  return options;
}

async function request<T>(task: Promise<T>, signal: AbortSignal, ms: number, message: string): Promise<T> {
  signal.throwIfAborted();
  let rejectWait: (error: Error) => void;
  const waiting = new Promise<never>((_, reject) => { rejectWait = reject; });
  const cancel = () => rejectWait(signal.reason);
  const timer = setTimeout(() => rejectWait(new WalletError(message)), ms);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([task, waiting]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function enableWallet(option: WalletOption, signal: AbortSignal, approved?: () => void) {
  signal.throwIfAborted();
  const wallet = await request(option.enable().catch(error => {
    throw new WalletError(walletMessage(error));
  }), signal, 45_000, "No response from the wallet. Open the extension and retry.");
  signal.throwIfAborted();
  approved?.();
  const timeout = "Couldn’t read your account details. Reconnect your wallet.";
  const network = await request(wallet.getNetworkId(), signal, 12_000, timeout);
  if (network !== 0) throw new WalletError("Switch your wallet to Cardano Preprod and try again.");
  signal.throwIfAborted();
  const account = await request(walletAccount(wallet), signal, 12_000, timeout);
  signal.throwIfAborted();
  return { id: option.id, wallet, ...account };
}

export type Session = Awaited<ReturnType<typeof enableWallet>>;

const preference = "dwelt:wallet";

export function savedWallet() {
  try { return localStorage.getItem(preference); } catch { return null; }
}

export function rememberWallet(id: string | null) {
  try {
    if (id) localStorage.setItem(preference, id);
    else localStorage.removeItem(preference);
  } catch {}
}

export async function restoreWallet(id: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  for (const delay of [0, 150, 350, 750, 1500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    deadline.throwIfAborted();
    const options = await request(wallets(), deadline, 10_000, "Wallet discovery timed out.");
    const option = options.find(wallet => wallet.id === id);
    if (!option) continue;
    deadline.throwIfAborted();
    if (!await request(option.isEnabled(), deadline, 3_000, "Wallet permission check timed out.")) return null;
    if (savedWallet() !== id) return null;
    return enableWallet(option, deadline);
  }
  return null;
}
