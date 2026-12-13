import type { BuiltTx } from "@meshsdk/core";
import { useEffect, useMemo, useState } from "react";
import type { DweltLending, LendingSnapshot } from "../src/lending.js";
import { LENDING_RISK, maximumDebt, quoteBorrow } from "../src/lending-quotes.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import type { Connection } from "./lending-client";
import { units, type DemoNetwork } from "./market";
import { sameWalletAccount, walletAccount, type Session } from "./wallet";
import { useNativeFeed, type DemoConfig } from "./native-feed";
import { nativeRequests, type NativePair } from "./feed-requests";

type Scope = { config?: DemoConfig; session: Session | null; revision: number; marketKey?: string };
type State = {
  scope?: Scope; connection?: Connection; snapshot?: LendingSnapshot; verified?: boolean;
  balances?: Awaited<ReturnType<DweltLending["walletBalances"]>>; poolError?: string; walletError?: string;
};

export type Submit = (build: (market: DweltLending) => Promise<BuiltTx>, done: string) => Promise<boolean>;
export type LendingView = ReturnType<typeof useLending>;
export type TicketProps = { view: LendingView; busy: boolean; submit: Submit; connect: () => void; session: Session | null };
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export const adaText = (value?: bigint | null) => value == null ? "—" : `${units(value)} ADA`;
export const inputUnits = (value: bigint, decimals = 6) => units(value, decimals, decimals).replaceAll(",", "");
export const ratio = (numerator: bigint, denominator: bigint) => denominator === 0n ? "—" : `${units(numerator * 10_000n / denominator, 2)}%`;

export function marketUrl(href: string, pair: NativePair) {
  const url = new URL(href);
  if (pair) url.searchParams.set("pair", pair);
  else url.searchParams.delete("pair");
  return url;
}

export type PendingTx = { hash: string; until: number; network: DemoNetwork; poolUnit: string; done: string; pair: NativePair };
const pendingKey = "dwelt-lending-pending";

export function restorePending(): PendingTx | null {
  try {
    const tx = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (!tx || !/^[0-9a-f]{64}$/.test(tx.hash) || !/^[0-9a-f]{64}$/.test(tx.poolUnit) ||
        !Number.isSafeInteger(tx.until) || !["devnet", "preprod", "preview"].includes(tx.network) ||
        typeof tx.done !== "string") return null;
    const pair = tx.pair ?? "";
    if (pair !== "" && !(pair === "tusdm-ada" && tx.network === "preprod")) return null;
    return { ...tx, pair };
  } catch { return null; }
}

export function persistPending(tx: PendingTx | null) {
  try {
    if (tx) sessionStorage.setItem(pendingKey, JSON.stringify(tx));
    else sessionStorage.removeItem(pendingKey);
  } catch { /* Monitoring continues in memory when storage is unavailable. */ }
}

export function loanToValue(collateral: bigint, price: bigint, debt: bigint) {
  return ratio(debt * PRICE_SCALE, collateral * price);
}

export function healthFactor(collateral: bigint, price: bigint, debt: bigint) {
  if (!debt) return "—";
  const hundredths = collateral * price * BigInt(LENDING_RISK.liquidationLtvBps) / (debt * PRICE_SCALE * 100n);
  return `${units(hundredths, 2)}×`;
}

export function collateralForDebt(debt: bigint, price: bigint, ltvBps: number = LENDING_RISK.maxLtvBps) {
  const divisor = price * BigInt(ltvBps);
  return (debt * PRICE_SCALE * 10_000n + divisor - 1n) / divisor;
}

export function borrowCapacity(collateral: bigint, price: bigint | null, cash: bigint | undefined, debt: bigint | null = null) {
  if (price == null || price <= 0n || cash == null) return null;
  const limit = maximumDebt(collateral, price);
  const capped = cash < limit ? cash : limit;
  const maximum = quoteBorrow(capped).received > 0n ? capped : 0n;
  const quote = debt && debt <= maximum ? quoteBorrow(debt) : null;
  return { maximum, poolLimited: cash < limit, quote: quote && quote.received > 0n ? quote : null };
}

export function borrowPortion(maximum: bigint, percent: 25 | 50 | 75 | 100) {
  const principal = maximum * BigInt(percent) / 100n;
  return quoteBorrow(principal).received > 0n ? principal : null;
}

export function borrowExample(price: bigint | null, cash: bigint | undefined, decimals: number) {
  if (price == null || price <= 0n || cash == null || cash <= 0n) return null;
  const debt = cash >= 80_000_000n ? 80_000_000n : cash / 2n;
  if (quoteBorrow(debt).received <= 0n) return null;

  const minimum = collateralForDebt(debt, price, 5_000);
  const step = 10n ** BigInt(Math.max(0, minimum.toString().length - 2));
  const collateral = (minimum + step - 1n) / step * step;
  if (debt > maximumDebt(collateral, price)) return null;
  return { qty: units(collateral, decimals, decimals), debtInput: inputUnits(debt) };
}

export function marketScope(config: DemoConfig | undefined, session: Session | null, revision: number): Scope {
  const marketKey = config?.deployment ? JSON.stringify([config.network, config.nativeIdentity, config.deployment]) : undefined;
  return { config, session, revision, marketKey };
}

function matchingSnapshot(data: State, scope: Scope) {
  return scope.marketKey && data.scope?.marketKey === scope.marketKey ? data.snapshot : undefined;
}

export function marketState(data: State, scope: Scope, configError?: string) {
  const active = data.scope === scope ? data : {};
  const snapshot = matchingSnapshot(data, scope);
  const pool = active.verified && scope.config?.connected && !active.poolError && !configError ? snapshot?.pool : undefined;
  return { connection: active.connection, balances: active.balances, walletError: active.walletError, poolError: active.poolError,
    pool, lastPool: snapshot?.pool, loans: snapshot?.loans, receipts: snapshot?.receipts };
}

type PoolReader = Pick<DweltLending, "deployment" | "poolUnit" | "decodeSnapshot">;
const poolKey = (market: PoolReader) => `dwelt:pool:${market.deployment.network}:${market.poolUnit}`;

export function decodePool(market: PoolReader, text: string) {
  const data = JSON.parse(text);
  if (data.network !== market.deployment.network || data.poolUnit !== market.poolUnit || !Array.isArray(data.outputs)) {
    throw new Error("The pool response does not match the selected market.");
  }
  return market.decodeSnapshot(data.outputs);
}

export function previousPool(market: PoolReader) {
  try {
    const text = sessionStorage.getItem(poolKey(market));
    if (!text) return;
    const { at, body } = JSON.parse(text);
    const age = Date.now() - at;
    if (Number.isSafeInteger(at) && age >= 0 && age < 120_000) return decodePool(market, body);
  } catch {}
}

async function loadPool(market: DweltLending, pair: NativePair, signal: AbortSignal) {
  if (market.deployment.network !== "preprod") return market.snapshot();
  const response = await nativeRequests[pair].pool.read(AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
  if (!response.ok) throw new Error("Could not refresh the lending pool.");
  const body = await response.text();
  signal.throwIfAborted();
  const snapshot = decodePool(market, body);
  try { sessionStorage.setItem(poolKey(market), JSON.stringify({ at: Date.now(), body })); } catch {}
  return snapshot;
}

async function walletBalances(session: Session | null, connection: Connection) {
  if (!session) return undefined;
  if (connection.market) return connection.market.walletBalances();
  const feed = connection.config.feed;
  if (!feed) return undefined;
  const [assets, account] = await Promise.all([session.wallet.getBalance(), walletAccount(session.wallet)]);
  const unit = feed.source.base.policyId + feed.source.base.tokenName;
  const quantity = (name: string) => BigInt(assets.find(asset => asset.unit === name)?.quantity ?? "0");
  return { key: account.paymentKey, keys: account.paymentKeys, lovelace: quantity("lovelace"), collateral: quantity(unit) };
}

export function useLending(session: Session | null, revision: number, pair: NativePair) {
  const [data, setData] = useState<State>({});
  const native = useNativeFeed(pair, "collateral");
  const { config } = native;
  const scope = useMemo(() => marketScope(config, session, revision), [config, session, revision]);
  useEffect(() => {
    const { config, session } = scope;
    const abort = new AbortController();
    let timer: number;
    let walletTimeout: number;
    let checkingWallet = false;
    let cached: Connection | undefined;
    setData(previous => ({ scope, snapshot: matchingSnapshot(previous, scope) }));
    if (!config || pair === "usdcx-ada-v2") return;
    const active = config;
    function walletFailed() {
      if (!abort.signal.aborted) setData(previous => ({
        ...previous, balances: undefined, walletError: "Could not refresh the connected wallet.",
      }));
    }
    async function refreshWallet(current: Connection) {
      if (!session || checkingWallet) return;
      checkingWallet = true;
      try {
        const timeout = new Promise<never>((_, reject) => {
          walletTimeout = window.setTimeout(() => reject(new Error("Wallet refresh timed out.")), 15_000);
        });
        const balances = await Promise.race([walletBalances(session, current), timeout]);
        if (abort.signal.aborted) return;
        const wrongAccount = balances && !sameWalletAccount(session.paymentKeys, balances.keys);
        setData(previous => ({ ...previous, balances: wrongAccount ? undefined : balances,
          walletError: wrongAccount ? "Wallet account changed. Reconnect to continue." : undefined }));
      } catch {
        walletFailed();
      } finally {
        window.clearTimeout(walletTimeout);
        checkingWallet = false;
      }
    }
    async function refresh() {
      try {
        if (!cached) {
          const { connectMarket } = await import("./lending-client");
          if (abort.signal.aborted) return;
          cached = await connectMarket(active, session);
          if (abort.signal.aborted) return;
          const saved = active.network === "preprod" && cached.market ? previousPool(cached.market) : undefined;
          setData(previous => ({ ...previous, connection: cached, snapshot: previous.snapshot ?? saved }));
        }
        void refreshWallet(cached);
        const snapshot = cached.market && await loadPool(cached.market, pair, abort.signal);
        if (abort.signal.aborted || !snapshot) return;
        setData(previous => ({ ...previous, snapshot, verified: true, poolError: undefined }));
      } catch {
        if (!abort.signal.aborted) setData(previous => ({ ...previous, verified: false,
          poolError: !previous.connection ? "Could not connect to the lending pool."
            : previous.snapshot ? "Could not refresh the lending pool. Showing the last verified balances."
            : "Could not refresh the lending pool." }));
      } finally {
        if (!abort.signal.aborted) timer = window.setTimeout(refresh, 6_000);
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); window.clearTimeout(walletTimeout); };
  }, [scope, pair]);

  const feed = config?.deployment?.feed ?? config?.feed;
  const nativeIdentity = config?.nativeIdentity ? { ...config.nativeIdentity, network: config.network } : undefined;
  const active = marketState(data, scope, native.configError);
  const ownerKeys = useMemo(() => new Set(active.balances?.keys), [active.balances]);
  const poolLoading = !active.pool && !active.poolError && !native.configError && (!config || config.connected && !!config.deployment);
  return { ...active, ...native, pair, poolLoading, marketKey: scope.marketKey,
    error: active.poolError ?? active.walletError ?? native.configError, feed, nativeIdentity, ownerKeys,
    token: feed?.baseSymbol ?? nativeRequests[pair].symbol, decimals: feed?.baseDecimals ?? (pair ? 6 : 0) };
}
