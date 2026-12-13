import type { DweltLending } from "../src/lending.js";
import type { Connection } from "./lending-client";
import {
  checkWalletAccount, checkWalletNetwork, forgetWallet, restoreWallet, savedWallet, walletAccessError, walletAccount, walletRequest, type Session,
} from "./wallet";

type Balances = Awaited<ReturnType<DweltLending["walletBalances"]>>;
type Publish = (balances?: Balances, error?: string) => void;
export type SessionChange = { session: Session } | { session: null; error: string };
const readTimeout = 12_000;
const silentRetryDelays = [1_000, 3_000];
const retryTimeout = 4_000;

async function readBalances(session: Session, connection: Connection) {
  if (connection.market) return connection.market.walletBalances();
  const feed = connection.config.feed;
  if (!feed) return;
  const { wallet } = session;
  const [assets, account, network] = await Promise.all([wallet.getBalance(), walletAccount(wallet), wallet.getNetworkId()]);
  checkWalletNetwork(network);
  const unit = feed.source.base.policyId + feed.source.base.tokenName;
  const quantity = (name: string) => BigInt(assets.find(asset => asset.unit === name)?.quantity ?? "0");
  return { key: account.paymentKey, keys: account.paymentKeys, lovelace: quantity("lovelace"), collateral: quantity(unit) };
}

async function renewSession(session: Session, connection: Connection, signal: AbortSignal) {
  const next = await restoreWallet(session.id, signal);
  signal.throwIfAborted();
  if (!next) return;
  checkWalletAccount(session, next.paymentKeys);
  const { connectMarket } = await import("./lending-client");
  signal.throwIfAborted();
  const renewed = await walletRequest(connectMarket(connection.config, next), signal, readTimeout);
  signal.throwIfAborted();
  const balances = await walletRequest(readBalances(next, renewed), signal, readTimeout);
  if (!balances) return;
  checkWalletAccount(session, balances.keys);
  checkWalletAccount(next, balances.keys);
  return next;
}

export function watchWallet(session: Session, connection: Connection, publish: Publish, onSession: (change: SessionChange) => void) {
  const lifetime = new AbortController();
  let pending: AbortController | undefined;
  let timer: number | undefined;
  let failures = 0;
  let lastRenewal = -Infinity;
  let lastSuccess = -Infinity;

  function stop() {
    window.clearTimeout(timer);
    pending?.abort();
    pending = undefined;
  }

  function requireReconnect(message: string) {
    lifetime.abort();
    forgetWallet(session.id);
    onSession({ session: null, error: message });
  }

  async function refresh() {
    if (document.hidden || pending || lifetime.signal.aborted) return;
    window.clearTimeout(timer);
    pending = new AbortController();
    const { signal } = pending;
    if (!failures && Date.now() - lastSuccess > 30_000) publish();
    try {
      const retrying = failures > 0 && failures <= silentRetryDelays.length;
      const balances = await walletRequest(readBalances(session, connection), signal, retrying ? retryTimeout : readTimeout);
      if (signal.aborted) return;
      if (balances) checkWalletAccount(session, balances.keys);
      publish(balances);
      lastSuccess = Date.now();
      failures = 0;
      timer = window.setTimeout(refresh, 15_000);
    } catch (error) {
      if (signal.aborted) return;
      const denied = walletAccessError(error);
      if (denied) return requireReconnect(denied);
      failures++;
      if (failures === 1) publish();
      const delay = silentRetryDelays[failures - 1];
      if (delay !== undefined) {
        timer = window.setTimeout(refresh, delay);
        return;
      }

      if (savedWallet() === session.id && Date.now() - lastRenewal >= 60_000) {
        lastRenewal = Date.now();
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(readTimeout)]);
          const next = await renewSession(session, connection, deadline);
          if (signal.aborted) return;
          if (next && savedWallet() === session.id) {
            lifetime.abort();
            onSession({ session: next });
            return;
          }
        } catch (cause) {
          if (signal.aborted) return;
          const message = walletAccessError(cause);
          if (message) return requireReconnect(message);
        }
      }
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      publish(undefined, timedOut ? "Wallet took too long to respond. Retrying…" : "Couldn’t read wallet balances. Retrying…");
      timer = window.setTimeout(refresh, Math.min(30_000, 5_000 * (failures - silentRetryDelays.length)));
    } finally {
      if (!signal.aborted) pending = undefined;
    }
  }

  function visibility() {
    if (document.hidden) {
      stop();
      failures = 0;
      publish();
    } else void refresh();
  }
  function wake() {
    // A burst of browser events must not use up the scheduled retries.
    if (!failures || failures > silentRetryDelays.length) void refresh();
  }
  const { signal } = lifetime;
  document.addEventListener("visibilitychange", visibility, { signal });
  window.addEventListener("pageshow", wake, { signal });
  window.addEventListener("online", wake, { signal });
  window.addEventListener("focus", wake, { signal });
  visibility();
  return () => { lifetime.abort(); stop(); };
}
