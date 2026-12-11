import { BlockfrostProvider, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { useEffect, useMemo, useState } from "react";
import { DweltLending, LENDING_RISK, type LendingDeployment, type LendingLoan, type LendingPool, type LendingReceipt } from "../src/lending.js";
import { DweltOracle, PRICE_SCALE, resolveDevnetNetwork, type NativeFeedDeployment, type PoolPriceReading } from "../src/index.js";
import { sameWalletAccount, units, walletAccount, type DemoNetwork, type Session } from "./market";

type Config = {
  network: DemoNetwork; kind: "blockfrost" | "yaci"; connected: boolean;
  deployment: LendingDeployment | null; feed: NativeFeedDeployment | null;
};

type Connection = {
  market?: DweltLending;
  oracle?: DweltOracle;
  provider: BlockfrostProvider | YaciProvider;
  config: Config;
};

type State = {
  config?: Config; connection?: Connection; pool?: LendingPool; loans?: LendingLoan[]; receipts?: LendingReceipt[];
  balances?: Awaited<ReturnType<DweltLending["walletBalances"]>>; reading?: PoolPriceReading; error?: string;
};

export type Submit = (build: (market: DweltLending) => Promise<BuiltTx>, done: string) => Promise<boolean>;
export type LendingView = ReturnType<typeof useLending>;
export type TicketProps = { view: LendingView; busy: boolean; submit: Submit; connect: () => void; session: Session | null };
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export const adaText = (value?: bigint | null) => value == null ? "—" : `${units(value)} ADA`;
export const inputUnits = (value: bigint, decimals = 6) => units(value, decimals, decimals).replaceAll(",", "");
export const ratio = (numerator: bigint, denominator: bigint) => denominator === 0n ? "—" : `${units(numerator * 10_000n / denominator, 2)}%`;

export function healthFactor(collateral: bigint, price: bigint, debt: bigint) {
  if (!debt) return "—";
  const hundredths = collateral * price * BigInt(LENDING_RISK.liquidationLtvBps) / (debt * PRICE_SCALE * 100n);
  return `${units(hundredths, 2)}×`;
}

async function connection(config: Config, session: Session | null): Promise<Connection> {
  const url = new URL("/api/demo/chain/", window.location.origin).href;
  const provider = config.kind === "yaci" ? new YaciProvider(url) : new BlockfrostProvider(url);
  if (!config.connected || !(config.deployment || config.feed)) return { config, provider };
  const network = config.network === "devnet" ? await resolveDevnetNetwork(provider) : config.network;
  const input = { provider, network, wallet: session?.wallet };
  const deployed = config.deployment;
  const feed = deployed?.feed ?? config.feed;
  const market = deployed ? new DweltLending({ ...input, deployment: deployed }) : undefined;
  const oracle = market?.oracle ?? (feed ? new DweltOracle({ ...input, deployment: feed }) : undefined);
  return { provider, market, oracle, config };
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
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: number;
    let cached: Connection | undefined;
    let key = "";
    setData({});
    async function refresh() {
      try {
        const response = await fetch("/api/demo/lending-config", { cache: "no-store", signal: abort.signal });
        if (!response.ok) throw new Error("Could not load the lending market configuration.");
        const config: Config = await response.json();
        if (abort.signal.aborted) return;
        const identity = JSON.stringify(config);
        if (!cached || key !== identity) {
          setData({ config });
          cached = await connection(config, session);
          key = identity;
        }
        const { market, oracle } = cached;
        const [snapshot, price, wallet] = await Promise.allSettled([
          market?.snapshot(), oracle?.read(), walletBalances(session, cached),
        ]);
        if (abort.signal.aborted) return;
        const poolState = snapshot.status === "fulfilled" ? snapshot.value : undefined;
        const balances = wallet.status === "fulfilled" ? wallet.value : undefined;
        const wrongAccount = balances && (!session || !sameWalletAccount(session.paymentKeys, balances.keys));
        const failed = [snapshot, price, wallet].find(result => result.status === "rejected");
        setData({ config, connection: cached, ...poolState,
          reading: price.status === "fulfilled" ? price.value : undefined,
          balances: wrongAccount ? undefined : balances, error: wrongAccount ? "Wallet account changed. Reconnect to continue."
            : failed?.status === "rejected" ? message(failed.reason) : undefined });
      } catch (cause) {
        if (!abort.signal.aborted) setData({ error: message(cause) });
      } finally {
        if (!abort.signal.aborted) timer = window.setTimeout(refresh, 6000);
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [session, revision]);

  const feed = data.config?.deployment?.feed ?? data.config?.feed;
  const reading = data.reading;
  const expired = feed && reading && BigInt(now) - reading.lastObservationMs > BigInt(feed.maxStalenessMs);
  const status = expired ? "stale" : reading?.status;
  const price = status === "live" && reading?.twap && reading.twap > 0n ? reading.twap : null;
  const nativeIdentity = feed && data.connection?.oracle ? { policyId: data.connection.oracle.policyId, feedName: feed.feedName } : undefined;
  const ownerKeys = useMemo(() => new Set(data.balances?.keys ?? (!data.error ? session?.paymentKeys : [])),
    [data.balances, data.error, session]);
  return { ...data, feed, nativeIdentity, now, status, price, ownerKeys, token: feed?.baseSymbol ?? "Collateral", decimals: feed?.baseDecimals ?? 6 };
}
