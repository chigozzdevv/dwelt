import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { LENDING_RISK, quoteWithdrawal } from "../src/lending-quotes.js";
import { explorer, relativeTime, shorten, units } from "./market";
import {
  enableWallet, forgetWallet, rememberWallet, restoreWallet, sameWalletAccount, savedWallet,
  walletAccessError, walletMessage, wallets, type Session, type WalletOption,
} from "./wallet";
import type { SessionChange } from "./wallet-refresh";
import {
  adaText, marketUrl, persistPending, ratio, restorePending, useLending,
  type LendingView, type PendingTx, type Submit, type TicketProps,
} from "./lending-market";
import { sendLendingTx, type Notice } from "./lending-tx";
import { BorrowTicket, CollateralPicker, CollateralPreview, SupplyTicket } from "./lending-ticket";
import { apiUrl, selectedFeed, type NativePair } from "./feed-requests";
import { LoanList, MarketLoans } from "./loan-list";
import { PoolChecks } from "./pool-checks";
import { PriceChart } from "./price-chart";
import { LoadingValue, Metric, usePriceDisplay } from "./metric";
import { Header } from "./header";
import "./styles.css";

const pages = { markets: "Markets", borrow: "Borrow", supply: "Supply" } as const;
type Page = keyof typeof pages;
function currentRoute(): Page | "preview" {
  const hash = window.location.hash.slice(1);
  if (hash === "borrow" || hash === "preview") return hash;
  return hash === "supply" || hash === "lp" ? "supply" : "markets";
}

const destinations = {
  markets: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  borrow: <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
  supply: <path d="M12 15V3m-5 5 5-5 5 5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
};

function LendingNav({ page, preview }: { page: Page; preview: boolean }) {
  return <nav className="lending-nav" aria-label="Lending navigation">
    {(Object.keys(pages) as Page[]).map(id =>
      <a key={id} href={preview && id !== "borrow" ? `/demo#${id}` : `#${id}`} aria-current={page === id ? "page" : undefined}>
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{destinations[id]}</svg>
        {pages[id]}
      </a>)}
  </nav>;
}

function WalletMenu({ session, restoring, shown, show, onConnect, onDisconnect, busy }: {
  session: Session | null; restoring: boolean; shown: boolean; show: (open: boolean) => void; busy: boolean;
  onConnect: (session: Session) => void; onDisconnect: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const attempt = useRef<AbortController | null>(null);
  const [available, setAvailable] = useState<WalletOption[]>();
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [scan, setScan] = useState(0);

  function close() {
    attempt.current?.abort();
    attempt.current = null;
    show(false);
  }

  useEffect(() => {
    if (!shown) {
      dialog.current?.close();
      setAvailable(undefined);
      setPending(undefined);
      setFailure(undefined);
      return;
    }
    dialog.current?.showModal();
    if (session) return;
    let active = true;
    setAvailable(undefined);
    setFailure(undefined);
    const timeout = window.setTimeout(() => {
      active = false;
      setFailure("Wallet discovery timed out. Try again.");
    }, 10_000);
    void wallets().then(list => {
      if (active) setAvailable(list);
    }, () => {
      if (active) setFailure("Could not load wallets. Try again.");
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      active = false;
      window.clearTimeout(timeout);
      attempt.current?.abort();
    };
  }, [shown, session, scan]);

  async function connect(option: WalletOption) {
    if (attempt.current || busy) return;
    const controller = new AbortController();
    attempt.current = controller;
    setFailure(undefined);
    setPending(`Approve the connection in ${option.name}.`);
    try {
      const connected = await enableWallet(option, controller.signal, () => setPending("Reading wallet account…"));
      if (controller.signal.aborted) return;
      onConnect(connected);
      close();
    } catch (error) {
      if (!controller.signal.aborted) setFailure(walletMessage(error));
    } finally {
      if (attempt.current === controller) {
        attempt.current = null;
        setPending(undefined);
      }
    }
  }

  const label = session ? shorten(session.address) : restoring ? "Reconnecting…" : "Connect wallet";
  return <>
    <button className="wallet-button" title={label} aria-label={label} type="button" aria-haspopup="dialog" disabled={busy} onClick={() => show(true)}>
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7">
        <path d="M19 8V4L5 6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16V8H5a2 2 0 0 1-2-1" />
        <path d="M21 12h-5a2 2 0 0 0 0 4h5" />
      </svg>
      {label}
    </button>
    <dialog ref={dialog} className="wallet-list" aria-labelledby="wallet-title" onCancel={close}
      onClick={event => { if (event.target === dialog.current) close(); }}>
      <div>
        <div className="section-heading"><h2 id="wallet-title">{session ? "Wallet" : "Connect wallet"}</h2>
          <button type="button" className="close-wallet" aria-label="Close wallet options" onClick={close}>×</button>
        </div>
        {session ? <button type="button" onClick={() => { onDisconnect(); close(); }}>Disconnect wallet</button>
          : pending ? <>
            <p role="status">{pending}</p>
            <button type="button" onClick={close}>Cancel</button>
          </> : <>
            {failure && <p role="alert">{failure}</p>}
            {!failure && !available && <p role="status">Finding wallets…</p>}
            {available?.map(option => <button key={option.id} type="button" onClick={() => connect(option)}>
              {option.icon && <img src={option.icon} alt="" />}{option.name}
            </button>)}
            {available?.length === 0 && <p role="status">No Cardano wallet detected.</p>}
            {(failure || available?.length === 0) && <button type="button" onClick={() => setScan(n => n + 1)}>Scan again</button>}
          </>}
      </div>
    </dialog>
  </>;
}

function FeedDetails({ view }: { view: LendingView }) {
  const { reading, status } = view;
  const observed = "observedAt" in view ? view.observedAt : reading?.lastObservationMs;
  const amount = view.price ?? (observed === reading?.lastObservationMs ? reading?.twap ?? (reading?.price || undefined) : undefined);
  const price = usePriceDisplay(amount, view.feed);
  const windowLabel = view.feed ? `${view.feed.windowMs / 60_000}m TWAP` : "TWAP";
  const basis = !amount && reading?.sources ? "Observed"
    : !amount || status === "live" ? windowLabel : reading?.twap != null ? `Last ${windowLabel}` : "Last confirmed";
  return <section className="panel feed-summary">
    <div className="section-heading"><h2>Collateral price</h2>
      {status === "loading" ? <LoadingValue /> : <span className={status === "live" ? "feed-state live-state" : "feed-state"}>{view.statusLabel}</span>}
    </div>
    {(amount != null || !reading?.sources) && <div className="feed-quote" data-exact={price.exact} aria-busy={status === "loading"}>
      <strong>{status === "loading" ? <LoadingValue /> : price.format(amount)}</strong>
      {view.feed && amount != null && price.unit}
    </div>}
    <div className="quote-footer">
      <span>{status === "loading" ? <LoadingValue /> : <>{basis}{observed != null && ` · ${relativeTime(observed, view.now)}`}</>}</span>
      <a className="inline-link" href={view.pair ? `/feeds?pair=${view.pair}` : "/feeds"}>View feed ↗</a>
    </div>
    {!view.configError && view.feedError && <p className="field-note" role="status">{view.feedError}</p>}
    {view.feed && reading && <PoolChecks feed={view.feed} reading={reading} nested />}
  </section>;
}

function Markets({ view }: { view: LendingView }) {
  const [history, setHistory] = useState(true);
  const { feed, token } = view;
  const pool = view.pool ?? view.lastPool;
  const loading = !pool && view.poolLoading;
  const configuring = !view.config && !view.configError;
  const utilization = pool ? pool.cash + pool.debt === 0n ? "0%" : ratio(pool.debt, pool.cash + pool.debt) : "—";
  return <>
    <div className="market-stats" aria-busy={loading}>
      <Metric label={pool && !view.pool ? "Last known liquidity" : "Available liquidity"} loading={loading}>{adaText(pool?.cash)}</Metric>
      <Metric label="Total borrowed" loading={loading}>{adaText(pool?.debt)}</Metric>
      <Metric label="Pool utilization" loading={loading}>{utilization}</Metric>
    </div>
    <div className="lending-columns">
      <section className="panel reserve-panel" aria-label="Lending market">
        <div className="reserve-title"><span className="ada-icon" aria-hidden="true">₳</span><div><h2>Cardano</h2><span>ADA</span></div></div>
        <div className="reserve-details">
          <Metric label="Collateral" loading={configuring}>{feed ? token : "—"}</Metric>
          <Metric label="Borrow limit">{LENDING_RISK.maxLtvBps / 100}% LTV</Metric>
          <Metric label="Origination fee">{LENDING_RISK.originationFeeBps / 100}%</Metric>
        </div>
        <div className="market-actions"><a className="primary-button" href="#borrow">Borrow ADA</a><a className="secondary-button" href="#supply">Supply ADA</a></div>
      </section>
      <FeedDetails view={view} />
    </div>
    <MarketLoans view={view} />
    {(configuring || feed && view.nativeIdentity) && <section className="panel history-panel">
      <button className="disclosure" type="button" aria-expanded={history} onClick={() => setHistory(!history)}>
        <span>{feed && `${token}/ADA `}Price history</span><span aria-hidden="true" className="caret" /></button>
      {history && <div className="feed-chart">{feed ? <PriceChart pair={`${token}/ADA`} nativePair={view.pair} nativeIdentity={view.nativeIdentity}
        baseDecimals={view.decimals} quoteDecimals={feed.quoteDecimals} windowMs={feed.windowMs} /> : <LoadingValue />}</div>}
    </section>}
  </>;
}

function Supplied({ view, session }: TicketProps) {
  const mine = view.balances && view.receipts?.filter(item => view.ownerKeys.has(item.lender));
  const pool = view.pool ?? view.lastPool;
  const loading = !pool && view.poolLoading;
  const waiting = !!session && !view.walletError && (loading || !!pool && !mine);
  const claim = pool && mine && session ? mine.reduce((total, receipt) => total + quoteWithdrawal(pool, receipt.shares), 0n) : null;
  return <section className="panel"><div className="section-heading"><h2>{session ? "Your supply" : "Pool details"}</h2></div>
    {session && <div className="feed-quote"><strong>{waiting ? <LoadingValue /> : claim == null ? "—" : units(claim)}</strong><span>ADA</span></div>}
    <div className="detail-rows">
      {session ? <Metric label="Supply receipts" loading={waiting}>{mine ? mine.length : "—"}</Metric>
        : <Metric label="Pool value" loading={loading}>{pool ? adaText(pool.cash + pool.debt) : "—"}</Metric>}
      <Metric label={pool && !view.pool ? "Last share value" : "Share value"} loading={loading}>{pool && pool.shares > 0n ? adaText(quoteWithdrawal(pool, 1_000_000n)) : "—"}</Metric>
    </div>
    {pool && <p className="field-note">Bad debt can reduce your balance. Withdrawals depend on available ADA.</p>}
  </section>;
}

function useWalletSession() {
  const [{ session, error }, update] = useState<{ session: Session | null; error?: string }>({ session: null });
  const [restoreId, setRestoreId] = useState(savedWallet);
  useEffect(() => {
    if (!restoreId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void restoreWallet(restoreId, signal).then(connected => {
      if (!signal.aborted && savedWallet() === restoreId) update({ session: connected });
    }).catch(cause => {
      const error = walletAccessError(cause);
      if (signal.aborted || !error || savedWallet() !== restoreId) return;
      forgetWallet(restoreId);
      update({ session: null, error });
    }).finally(() => {
      if (!signal.aborted) setRestoreId(null);
    });
    return () => controller.abort();
  }, [restoreId]);

  function setSession(next: Session | null) {
    setRestoreId(null);
    rememberWallet(next?.id ?? null);
    update({ session: next });
  }
  const onSession = useCallback((change: SessionChange) => {
    update(current => current.session === session ? change : current);
  }, [session]);
  return { session, error, setSession, onSession, restoring: !!restoreId, cancelRestore: () => setRestoreId(null) };
}

function App() {
  const account = useWalletSession();
  const [pending, setPending] = useState(restorePending);
  const [pair, setPair] = useState(() => pending?.pair ?? selectedFeed(location.search)?.native);
  const submitting = useRef(false);

  useEffect(() => {
    function navigate() {
      const requested = selectedFeed(location.search)?.native;
      if (requested === pair) return;
      if (pair !== undefined && (submitting.current || pending)) {
        history.replaceState(null, "", marketUrl(location.href, pair));
      } else setPair(requested);
    }
    navigate();
    window.addEventListener("popstate", navigate);
    return () => window.removeEventListener("popstate", navigate);
  }, [pair, pending]);

  function select(next: NativePair) {
    if (next === pair || pending || submitting.current) return;
    history.pushState(null, "", marketUrl(location.href, next));
    setPair(next);
  }

  if (pair === undefined || (pair.endsWith("-v2") && pair !== "usdcx-ada-v2")) return <>
    <Header />
    <main className="wrap lending-workspace" id="content" tabIndex={-1}>
      <h1>Unknown lending market</h1>
      <a className="inline-link" href="/demo">View lending markets →</a>
    </main>
  </>;
  return <LendingMarket key={pair} pair={pair} select={select} account={account}
    pending={pending} setPending={setPending} submitting={submitting} />;
}

function LendingMarket({ pair, select, account, pending, setPending, submitting }: {
  pair: NativePair; select: (pair: NativePair) => void; account: ReturnType<typeof useWalletSession>;
  pending: PendingTx | null; setPending: (tx: PendingTx | null) => void; submitting: RefObject<boolean>;
}) {
  const { session, setSession, restoring, cancelRestore } = account;
  const [route, setRoute] = useState(currentRoute);
  const preview = pair === "usdcx-ada-v2";
  const page = preview || route === "preview" ? "borrow" : route;
  const [walletMenu, setWalletMenu] = useState<"wallet" | "reconnect" | null>(null);
  const [revision, setRevision] = useState(0);
  const [signing, setSigning] = useState(false);
  const complete = useRef<((confirmed: boolean) => void) | undefined>(undefined);
  const busy = signing || pending !== null;
  const view = useLending(session, revision, pair, busy || !!walletMenu, account.onSession);
  const walletError = account.error ?? view.walletError;
  const [notice, setNotice] = useState<Notice | undefined>(() => pending
    ? { label: `Checking ${pending.network} transaction confirmation`, hash: pending.hash } : undefined);
  useEffect(() => {
    const navigate = () => setRoute(currentRoute());
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);

  useEffect(() => {
    if (session && route === "preview") window.location.replace("#borrow");
  }, [route, session]);

  useEffect(() => {
    const connection = view.connection;
    if (!pending || !connection || connection.config.network !== pending.network) return;
    const tx = pending;
    const { provider } = connection;
    const abort = new AbortController();
    let timer: number;
    let checks = 0;

    function finish(confirmed: boolean, label: string) {
      if (abort.signal.aborted) return;
      persistPending(null);
      setPending(null);
      setNotice({ label, hash: confirmed ? tx.hash : undefined, error: !confirmed });
      complete.current?.(confirmed);
      complete.current = undefined;
      setRevision(number => number + 1);
    }

    const lookup = () => fetch(apiUrl(`/api/demo/chain/txs/${tx.hash}`), {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]), cache: "no-store",
    });
    async function check() {
      try {
        const record = await lookup();
        if (record.ok) {
          const info = await record.json();
          if (info.hash === tx.hash) {
            if (info.valid_contract === false || info.invalid === true) {
              return finish(false, "The contract rejected this transaction. Check your wallet for collateral charges.");
            }
            const outputs = await provider.fetchUTxOs(tx.hash);
            if (outputs.some(output => output.input.txHash === tx.hash && output.output.amount.some(asset =>
              asset.unit === tx.poolUnit && asset.quantity === "1"))) return finish(true, tx.done);
          }
        } else if (record.status === 404 && checks % 3 === 0) {
          const tip = await provider.get("blocks/latest");
          const time = Number(tip?.time) * 1000;
          if (Number.isSafeInteger(time) && time >= tx.until + 120_000 && (await lookup()).status === 404) {
            return finish(false, "Transaction expired without confirmation. Review your balances before retrying.");
          }
        }
      } catch { /* Unknown delivery stays locked while the indexer recovers. */ }
      checks++;
      if (!abort.signal.aborted) timer = window.setTimeout(check, 4000);
    }
    void check();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [pending, view.connection, setPending]);

  useEffect(() => {
    document.title = `${page === "markets" ? "Lending markets" : pages[page]} · Dwelt`;
    window.scrollTo(0, 0);
  }, [page]);

  const submit: Submit = async (build, done) => {
    const { connection, balances } = view;
    if (preview || !connection?.market || !view.pool || !balances || !session || !sameWalletAccount(session.paymentKeys, balances.keys) ||
        pending || submitting.current || selectedFeed(location.search)?.native !== pair) return false;
    submitting.current = true;
    setSigning(true);
    const market = connection.market;
    try {
      const tracking = await sendLendingTx(connection.provider, () => build(market), {
        network: connection.config.network, poolUnit: market.poolUnit, pair, done,
      }, setNotice);
      if (!tracking) return false;
      return await new Promise<boolean>(resolve => { complete.current = resolve; setPending(tracking); });
    } finally {
      submitting.current = false;
      setSigning(false);
    }
  };

  function showWallet(open: boolean) {
    if (open) cancelRestore();
    setWalletMenu(open ? "wallet" : null);
  }
  const props: TicketProps = { view, busy: busy || !!walletMenu, session, submit, connect: () => showWallet(true) };
  const network = view.config?.network;
  const txUrl = notice?.hash ? explorer(pending?.network ?? network, notice.hash) ?? apiUrl(`/api/demo/chain/txs/${notice.hash}`) : null;
  return <>
    <Header nativePair={pair} action={<WalletMenu busy={busy} session={walletMenu === "reconnect" ? null : session}
      restoring={restoring} shown={!!walletMenu} show={showWallet}
      onConnect={connected => { setSession(connected); setNotice(undefined); }} onDisconnect={() => setSession(null)} />} />
    <div className="wrap lending-layout">
      <LendingNav page={page} preview={preview} />
      <main className="lending-workspace" id="content" tabIndex={-1}>
        <div className="lending-title">
          <h1>{page === "markets" ? "Lending markets" : page === "borrow" ? "Borrow ADA" : pages[page]}</h1>
          <div className="market-context">
            {page !== "borrow" && <CollateralPicker view={view} disabled={props.busy} onSelect={select} pool />}
            <span className="network-label" role="status">
              {network === "devnet" ? "Local devnet" : network ?? (view.error ? null : <LoadingValue />)}
            </span>
          </div>
        </div>
        {view.error ? <p className="lending-notice" role="status">{view.error}</p>
          : walletError ? <div className="lending-notice wallet-notice" role="status">
            {walletError}
            <button type="button" className="text-button" disabled={props.busy} aria-haspopup="dialog"
              onClick={() => setWalletMenu("reconnect")}>Reconnect wallet</button>
          </div>
          : !view.config ? null
          : !view.config.connected ? <p className="lending-notice" role="status">Network unavailable.</p>
          : !preview && !view.config.deployment && <p className="lending-notice" role="status">Lending unavailable on this network.</p>}
        {preview ? <CollateralPreview view={view} onSelect={select}>
          <FeedDetails view={view} />
        </CollateralPreview> : page === "markets" ? <Markets view={view} /> : page === "borrow" ? <>
          <BorrowTicket {...props} preview={route === "preview" && !session} onSelect={select}>
            <FeedDetails view={view} />
          </BorrowTicket>
          <LoanList {...props} />
        </> : <div className="lending-columns"><SupplyTicket {...props} /><Supplied {...props} /></div>}
      </main>
    </div>
    {notice && <div className={`toast${notice.error ? " toast-error" : ""}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.label}</span>{txUrl ? <a href={txUrl} target="_blank" rel="noreferrer">View transaction ↗</a> : null}
      {!busy && <button type="button" aria-label="Dismiss message" onClick={() => setNotice(undefined)}>×</button>}</div>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
