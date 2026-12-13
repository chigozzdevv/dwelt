import type { BrowserWallet } from "@meshsdk/core";

type WalletAddresses = Pick<BrowserWallet, "getChangeAddress" | "getUsedAddresses" | "getUnusedAddresses">;

class WalletError extends Error {}
class WalletAccessError extends WalletError {}

function failureCode(error: unknown) {
  const failure = error as { code?: unknown; details?: { walletCode?: unknown; reason?: unknown }; cause?: { code?: unknown } };
  if (failure?.details?.reason === "accountChanged") return -4;
  const code = failure?.details?.walletCode ?? failure?.cause?.code ?? failure?.code;
  if (code === undefined || code === "WALLET_FAILED") {
    const wrapped = failure?.cause instanceof Error ? failure.cause : error;
    const embedded = wrapped instanceof Error && /"code"\s*:\s*(-3|-4)\b/.exec(wrapped.message);
    if (embedded) return Number(embedded[1]);
  }
  return code;
}

export function walletAccessError(error: unknown) {
  if (error instanceof WalletAccessError) return error.message;
  switch (failureCode(error)) {
    case -4: return "Wallet account changed. Reconnect to continue.";
    case -3: return "Wallet access was denied. Reconnect to continue.";
    case "NETWORK_MISMATCH": return "Switch your wallet to Cardano Preprod and reconnect.";
  }
}

export function walletMessage(error: unknown, signing = false) {
  if (error instanceof WalletError) return error.message;
  const failure = error as { code?: unknown };
  const code = failureCode(error);
  if (code === -4) return "Wallet account changed. Reconnect to continue.";
  if (signing && (failure?.code === "SIGN_DECLINED" || code === 2)) return "Signing cancelled. Nothing was submitted.";
  if (code === -3) {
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
  if (!paymentKey) throw new WalletAccessError("Select a payment account in your wallet.");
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

export function checkWalletAccount(session: Session, keys: readonly string[]) {
  if (!sameWalletAccount(session.paymentKeys, keys)) throw new WalletAccessError("Wallet account changed. Reconnect to continue.");
}

export function checkWalletNetwork(network: number) {
  if (network !== 0) throw new WalletAccessError("Switch your wallet to Cardano Preprod and try again.");
}

export type WalletOption = {
  id: string;
  name: string;
  icon?: string;
  isEnabled: () => Promise<boolean | undefined>;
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
        isEnabled: async () => provider.isEnabled?.(),
        enable: () => BrowserWallet.enable(id) });
    } catch { continue; }
  }
  return options;
}

export async function walletRequest<T>(task: Promise<T>, signal: AbortSignal, ms: number, message?: string): Promise<T> {
  signal.throwIfAborted();
  const deadline = Date.now() + ms;
  const timeout = () => message ? new WalletError(message) : new DOMException("Wallet read timed out.", "TimeoutError");
  let rejectWait: (error: Error) => void;
  const waiting = new Promise<never>((_, reject) => { rejectWait = reject; });
  const cancel = () => rejectWait(signal.reason);
  const timer = setTimeout(() => rejectWait(timeout()), ms);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await Promise.race([task, waiting]);
    // After sleep, the extension can respond before the browser runs the overdue timer.
    if (Date.now() >= deadline) throw timeout();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function enableWallet(option: WalletOption, signal: AbortSignal, approved?: () => void) {
  signal.throwIfAborted();
  const wallet = await walletRequest(option.enable().catch(error => {
    if (walletAccessError(error)) throw new WalletAccessError(walletMessage(error));
    throw new WalletError(walletMessage(error));
  }), signal, 45_000, "No response from the wallet. Open the extension and retry.");
  signal.throwIfAborted();
  approved?.();
  const timeout = "Couldn’t read your account details. Reconnect your wallet.";
  const network = await walletRequest(wallet.getNetworkId(), signal, 12_000, timeout);
  checkWalletNetwork(network);
  signal.throwIfAborted();
  const account = await walletRequest(walletAccount(wallet), signal, 12_000, timeout);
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

export function forgetWallet(id: string) {
  if (savedWallet() === id) rememberWallet(null);
}

export async function restoreWallet(id: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  for (const delay of [0, 150, 350, 750, 1500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    deadline.throwIfAborted();
    const options = await walletRequest(wallets(), deadline, 10_000, "Wallet discovery timed out.");
    const option = options.find(wallet => wallet.id === id);
    if (!option) continue;
    deadline.throwIfAborted();
    const enabled = await walletRequest(option.isEnabled(), deadline, 3_000, "Wallet permission check timed out.");
    if (savedWallet() !== id) return null;
    if (enabled === false) throw new WalletAccessError("Wallet access was revoked.");
    if (enabled !== true) return null;
    return enableWallet(option, deadline);
  }
  return null;
}
