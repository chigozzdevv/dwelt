import { BlockfrostProvider, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { useEffect, useMemo, useState } from "react";
import { DweltLending, LENDING_RISK, maximumDebt, quoteBorrow, type LendingLoan, type LendingPool, type LendingReceipt } from "../src/lending.js";
import { resolveDevnetNetwork } from "../src/ledger.js";
import { PRICE_SCALE } from "../src/price-scale.js";
import { units } from "./market";
import { sameWalletAccount, walletAccount, type Session } from "./wallet";
import { useNativeFeed, type DemoConfig } from "./native-feed";

type Connection = {
  market?: DweltLending;
  provider: BlockfrostProvider | YaciProvider;
  config: DemoConfig;
};

type State = {
  session?: Session | null; connection?: Connection; pool?: LendingPool; loans?: LendingLoan[]; receipts?: LendingReceipt[];
  balances?: Awaited<ReturnType<DweltLending["walletBalances"]>>; poolError?: string; walletError?: string;
};

export type Submit = (build: (market: DweltLending) => Promise<BuiltTx>, done: string) => Promise<boolean>;
export type LendingView = ReturnType<typeof useLending>;
export type TicketProps = { view: LendingView; busy: boolean; submit: Submit; connect: () => void; session: Session | null };
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export const adaText = (value?: bigint | null) => value == null ? "—" : `${units(value)} ADA`;
export const inputUnits = (value: bigint, decimals = 6) => units(value, decimals, decimals).replaceAll(",", "");
export const ratio = (numerator: bigint, denominator: bigint) => denominator === 0n ? "—" : `${units(numerator * 10_000n / denominator, 2)}%`;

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

export function borrowExample(price: bigint | null, cash: bigint | undefined, decimals: number) {
  if (price == null || price <= 0n || cash == null || cash <= 0n) return null;
  const debt = cash >= 80_000_000n ? 80_000_000n : cash / 2n;
  if (quoteBorrow(debt).received <= 0n) return null;

  // Target 50% LTV and round collateral up to two significant digits for readable inputs.
  const minimum = collateralForDebt(debt, price, 5_000);
  const step = 10n ** BigInt(Math.max(0, minimum.toString().length - 2));
  const collateral = (minimum + step - 1n) / step * step;
  if (debt > maximumDebt(collateral, price)) return null;
  return { qty: units(collateral, decimals, decimals), debtInput: inputUnits(debt) };
}

async function connection(config: DemoConfig, session: Session | null): Promise<Connection> {
  const url = new URL("/api/demo/chain/", window.location.origin).href;
  const provider = config.kind === "yaci" ? new YaciProvider(url) : new BlockfrostProvider(url);
  if (!config.connected || !(config.deployment || config.feed)) return { config, provider };
  const network = config.network === "devnet" ? await resolveDevnetNetwork(provider) : config.network;
  const input = { provider, network, wallet: session?.wallet };
  const deployed = config.deployment;
  const market = deployed ? new DweltLending({ ...input, deployment: deployed }) : undefined;
  return { provider, market, config };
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

export function useLending(session: Session | null, revision: number) {
  const [data, setData] = useState<State>({});
  const native = useNativeFeed();
  const { config } = native;
  useEffect(() => {
    const abort = new AbortController();
    let timer: number;
    let walletTimeout: number;
    let checkingWallet = false;
    let cached: Connection | undefined;
    setData({});
    if (!config) return;
    const active = config;
    function walletFailed() {
      if (!abort.signal.aborted) setData(previous => ({
        ...previous, balances: undefined, walletError: "Could not refresh the connected wallet.",
      }));
    }
    async function refreshWallet(current: Connection) {
      if (!session || checkingWallet) return;
      checkingWallet = true;
      walletTimeout = window.setTimeout(walletFailed, 15_000);
      try {
        const balances = await walletBalances(session, current);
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
          cached = await connection(active, session);
          if (abort.signal.aborted) return;
          setData({ session, connection: cached });
        }
        void refreshWallet(cached);
        const snapshot = await cached.market?.snapshot();
        if (abort.signal.aborted) return;
        setData(previous => ({ ...previous, ...snapshot, poolError: undefined }));
      } catch {
        if (!abort.signal.aborted) setData(previous => ({ ...previous, loans: undefined, receipts: undefined,
          poolError: !previous.connection ? "Could not connect to the lending pool."
            : previous.pool ? "Could not refresh the lending pool. Showing the last verified balances."
            : "Could not refresh the lending pool." }));
      } finally {
        if (!abort.signal.aborted) timer = window.setTimeout(refresh, 6_000);
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); window.clearTimeout(walletTimeout); };
  }, [config, session, revision]);

  const feed = config?.deployment?.feed ?? config?.feed;
  const nativeIdentity = config?.nativeIdentity ? { ...config.nativeIdentity, network: config.network } : undefined;
  const active = data.connection && (data.connection.config !== config || data.session !== session) ? {} : data;
  const ownerKeys = useMemo(() => new Set(active.balances?.keys), [active.balances]);
  const poolLoading = !active.pool && !active.poolError && !native.configError && (!config || config.connected && !!config.deployment);
  return { ...active, ...native, poolLoading, pool: active.poolError ? undefined : active.pool, lastPool: active.pool,
    error: active.poolError ?? active.walletError ?? native.configError, feed, nativeIdentity, ownerKeys,
    token: feed?.baseSymbol ?? "Collateral", decimals: feed?.baseDecimals ?? 6 };
}
