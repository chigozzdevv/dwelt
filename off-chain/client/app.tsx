import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { LENDING_RISK, quoteWithdrawal } from "../src/lending.js";
import { explorer, relativeTime, shorten, units, type DemoNetwork } from "./market";
import { enableWallet, sameWalletAccount, wallets, type Session } from "./wallet";
import { adaText, message, ratio, useLending, type LendingView, type Submit, type TicketProps } from "./lending-market";
import { BorrowTicket, SupplyTicket } from "./lending-ticket";
import { LoanList } from "./loan-list";
import { PriceChart } from "./price-chart";
import { Metric, usePriceDisplay } from "./metric";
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

function LendingNav({ page }: { page: Page }) {
  return <nav className="lending-nav" aria-label="Lending navigation">
    {(Object.keys(pages) as Page[]).map(id =>
      <a key={id} href={`#${id}`} aria-current={page === id ? "page" : undefined}>
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{destinations[id]}</svg>
        {pages[id]}
      </a>)}
  </nav>;
}

function WalletMenu({ session, shown, show, onConnect, onDisconnect, connecting }: {
  session: Session | null; shown: boolean; show: (open: boolean) => void;
  onConnect: (name: string) => void; onDisconnect: () => void; connecting: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (shown) dialog.current?.showModal();
    else dialog.current?.close();
  }, [shown]);
  const available = shown ? wallets() : [];
  const label = connecting ? "Connecting…" : session ? shorten(session.address) : "Connect wallet";
  return <>
    <button className="wallet-button" title={label} aria-label={label} type="button" aria-haspopup="dialog" disabled={connecting} onClick={() => show(true)}>
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7">
        <path d="M19 8V4L5 6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16V8H5a2 2 0 0 1-2-1" />
        <path d="M21 12h-5a2 2 0 0 0 0 4h5" />
      </svg>
      {label}
    </button>
    <dialog ref={dialog} className="wallet-list" aria-labelledby="wallet-title" onCancel={() => show(false)}
      onClick={event => { if (event.target === dialog.current) show(false); }}>
      <div>
        <div className="section-heading"><h2 id="wallet-title">{session ? "Wallet" : "Connect wallet"}</h2>
          <button type="button" className="close-wallet" aria-label="Close wallet options" onClick={() => show(false)}>×</button>
        </div>
        {session ? <button type="button" onClick={() => { onDisconnect(); show(false); }}>Disconnect wallet</button>
          : available.length ? available.map(option => <button key={option.id} type="button" onClick={() => {
            show(false);
            onConnect(option.id);
          }}>{option.icon && <img src={option.icon} alt="" />}{option.name}</button>)
            : <p>No Cardano wallet detected.</p>}
      </div>
    </dialog>
  </>;
}

function FeedDetails({ view }: { view: LendingView }) {
  const { reading, status } = view;
  const amount = reading?.twap ?? reading?.price;
  const price = usePriceDisplay(amount, view.feed);
  const basis = status === "live" ? "TWAP" : reading?.twap != null ? "Last verified TWAP" : "Last confirmed price";
  return <section className="panel feed-summary">
    <div className="section-heading"><h2>Collateral oracle</h2><span className={status === "live" ? "feed-state live-state" : "feed-state"}>{view.statusLabel}</span></div>
    <div className="feed-quote" data-exact={price.exact} aria-busy={status === "loading"}>
      <strong>{price.format(amount)}</strong>
      <span>{price.unit}{reading && ` · ${basis}`}</span>
    </div>
    <div className="detail-rows"><Metric label="Price window">{view.feed ? `${view.feed.windowMs / 60_000} min TWAP` : "—"}</Metric>
      <Metric label="Last observation">{view.reading ? relativeTime(view.reading.lastObservationMs, view.now) : "—"}</Metric></div>
    {view.feedError && <p className="field-note" role="status">{view.feedError}</p>}
    <a className="inline-link" href="/feeds">View feed ↗</a>
  </section>;
}

function Terms() {
  return <section className="panel"><div className="section-heading"><h2>Borrow terms</h2></div>
    <div className="detail-rows">
      <Metric label="Maximum loan to value">{LENDING_RISK.maxLtvBps / 100}%</Metric>
      <Metric label="Liquidation threshold">{LENDING_RISK.liquidationLtvBps / 100}%</Metric>
      <Metric label="Liquidation bonus">{LENDING_RISK.liquidationBonusBps / 100}%</Metric>
      <Metric label="One-time origination fee">{LENDING_RISK.originationFeeBps / 100}%</Metric>
    </div>
  </section>;
}

function Markets({ view }: { view: LendingView }) {
  const [history, setHistory] = useState(true);
  const { feed, token } = view;
  const pool = view.pool ?? view.lastPool;
  const utilization = pool ? pool.cash + pool.debt === 0n ? "0%" : ratio(pool.debt, pool.cash + pool.debt) : "—";
  return <>
    <div className="market-stats" aria-busy={view.poolLoading}>
      <Metric label="Available liquidity">{adaText(pool?.cash)}</Metric>
      <Metric label="Total borrowed">{adaText(pool?.debt)}</Metric>
      <Metric label="Pool utilization">{utilization}</Metric>
    </div>
    <div className="lending-columns">
      <section className="panel reserve-panel" aria-label="Lending market">
        <div className="reserve-title"><span className="ada-icon" aria-hidden="true">₳</span><div><h2>Cardano</h2><span>ADA</span></div></div>
        <div className="reserve-details">
          <Metric label="Collateral">{feed ? token : "—"}</Metric>
          <Metric label="Borrow limit">{LENDING_RISK.maxLtvBps / 100}% LTV</Metric>
          <Metric label="Origination fee">{LENDING_RISK.originationFeeBps / 100}%</Metric>
        </div>
        <div className="market-actions"><a className="primary-button" href="#borrow">Borrow ADA</a><a className="secondary-button" href="#supply">Supply ADA</a></div>
      </section>
      <FeedDetails view={view} />
    </div>
    {feed && view.nativeIdentity && <section className="panel history-panel">
      <button className="disclosure" type="button" aria-expanded={history} onClick={() => setHistory(!history)}>
        <span>{token}/ADA price history</span><span aria-hidden="true" className="caret" /></button>
      {history && <div className="feed-chart"><PriceChart pair={`${token}/ADA`} nativeIdentity={view.nativeIdentity}
        baseDecimals={view.decimals} quoteDecimals={feed.quoteDecimals} windowMs={feed.windowMs} /></div>}
    </section>}
  </>;
}

function Supplied({ view, session }: TicketProps) {
  const mine = view.balances && view.receipts?.filter(item => view.ownerKeys.has(item.lender));
  const pool = view.pool;
  const claim = pool && mine && session ? mine.reduce((total, receipt) => total + quoteWithdrawal(pool, receipt.shares), 0n) : null;
  return <section className="panel"><div className="section-heading"><h2>Your supply</h2></div>
    <div className="feed-quote"><strong>{claim == null ? "—" : units(claim)}</strong><span>ADA</span></div>
    <div className="detail-rows"><Metric label="Supply receipts">{session && mine ? mine.length : "—"}</Metric>
      <Metric label="Share value">{pool && pool.shares > 0n ? adaText(quoteWithdrawal(pool, 1_000_000n)) : "—"}</Metric>
    </div>
    <p className="field-note">Borrow fees accrue to the pool. Bad debt can reduce your supply. Withdrawals use available ADA.</p>
  </section>;
}

type PendingTx = { hash: string; until: number; network: DemoNetwork; poolUnit: string; done: string };
const pendingKey = "dwelt-lending-pending";
function restorePending(): PendingTx | null {
  try {
    const tx = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    return tx && /^[0-9a-f]{64}$/.test(tx.hash) && /^[0-9a-f]{64}$/.test(tx.poolUnit) &&
      Number.isSafeInteger(tx.until) && ["devnet", "preprod", "preview"].includes(tx.network) && typeof tx.done === "string" ? tx : null;
  } catch { return null; }
}

function persistPending(tx: PendingTx | null) {
  try {
    if (tx) sessionStorage.setItem(pendingKey, JSON.stringify(tx));
    else sessionStorage.removeItem(pendingKey);
  } catch { /* Monitoring continues in memory when storage is unavailable. */ }
}

function App() {
  const [route, setRoute] = useState(currentRoute);
  const page = route === "preview" ? "borrow" : route;
  const [session, setSession] = useState<Session | null>(null);
  const [walletMenu, setWalletMenu] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [revision, setRevision] = useState(0);
  const view = useLending(session, revision);
  const [signing, setSigning] = useState(false);
  const [pending, setPending] = useState(restorePending);
  const complete = useRef<((confirmed: boolean) => void) | undefined>(undefined);
  const busy = signing || pending !== null;
  const submitting = useRef(false);
  const [notice, setNotice] = useState<{ label: string; hash?: string; error?: boolean } | undefined>(() => pending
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
      setNotice({ label, hash: tx.hash, error: !confirmed });
      complete.current?.(confirmed);
      complete.current = undefined;
      setRevision(number => number + 1);
    }

    async function check() {
      try {
        const record = await fetch(`/api/demo/chain/txs/${tx.hash}`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]), cache: "no-store",
        });
        if (record.ok) {
          const info = await record.json();
          if (info.hash === tx.hash) {
            if (info.valid_contract === false || info.invalid === true) return finish(false, "On-chain script validation failed.");
            const outputs = await provider.fetchUTxOs(tx.hash);
            if (outputs.some(output => output.input.txHash === tx.hash && output.output.amount.some(asset =>
              asset.unit === tx.poolUnit && asset.quantity === "1"))) return finish(true, tx.done);
          }
        } else if (record.status === 404 && checks % 3 === 0) {
          const tip = await provider.get("blocks/latest");
          const time = Number(tip?.time) * 1000;
          if (Number.isSafeInteger(time) && time >= tx.until + 120_000) return finish(false, "Transaction expired without confirmation.");
        }
      } catch { /* Unknown delivery stays locked while the indexer recovers. */ }
      checks++;
      if (!abort.signal.aborted) timer = window.setTimeout(check, 4000);
    }
    void check();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [pending, view.connection]);

  useEffect(() => {
    document.title = `${page === "markets" ? "Lending markets" : pages[page]} · Dwelt`;
    window.scrollTo(0, 0);
  }, [page]);

  async function connect(name: string) {
    if (connecting) return;
    setConnecting(true);
    try { setSession(await enableWallet(name)); if (!busy) setNotice(undefined); }
    catch (error) { if (!busy) setNotice({ label: message(error), error: true }); }
    finally { setConnecting(false); }
  }

  const submit: Submit = async (build, done) => {
    const { connection, balances } = view;
    if (!connection?.market || !view.pool || !balances || !session || !sameWalletAccount(session.paymentKeys, balances.keys) || pending || submitting.current) return false;
    submitting.current = true;
    setSigning(true);
    let hash: string | undefined;
    try {
      setNotice({ label: "Preparing transaction" });
      const tx = await build(connection.market);
      const until = tx.validity?.until;
      if (!until || !Number.isSafeInteger(until)) throw new Error("The lending transaction is missing its expiry.");
      setNotice({ label: "Approve in your wallet" });
      await tx.sign();
      hash = tx.txHash;
      const tracking = { hash, until, network: connection.config.network, poolUnit: connection.market.poolUnit, done };
      persistPending(tracking);
      setNotice({ label: "Submitting transaction", hash });
      try {
        await tx.submit({ signal: AbortSignal.timeout(30_000) });
        setNotice({ label: "Waiting for confirmation", hash });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "REJECTED" || code === "MISSING_SIGNATURES" || code === "MISSING_SUBMITTER") throw error;
        setNotice({ label: "Submission not acknowledged. Checking the chain.", hash });
      }
      return await new Promise<boolean>(resolve => { complete.current = resolve; setPending(tracking); });
    } catch (error) {
      persistPending(null);
      setNotice({ label: message(error), hash, error: true });
      return false;
    } finally {
      submitting.current = false;
      setSigning(false);
    }
  };

  const props: TicketProps = { view, busy: busy || connecting, session, submit, connect: () => setWalletMenu(true) };
  const network = view.config?.network;
  const txUrl = notice?.hash ? explorer(pending?.network ?? network, notice.hash) ?? `/api/demo/chain/txs/${notice.hash}` : null;
  return <>
    <Header action={<WalletMenu connecting={connecting} session={session} shown={walletMenu} show={setWalletMenu}
      onConnect={connect} onDisconnect={() => setSession(null)} />} />
    <div className="wrap lending-layout">
      <LendingNav page={page} />
      <main className="lending-workspace" id="content" tabIndex={-1}>
        <div className="lending-title">
          <h1>{page === "markets" ? "Lending markets" : pages[page]}</h1>
          <span className="network-label" role="status">
            {network === "devnet" ? "Local devnet" : network ?? (view.error ? "" : "Loading…")}
          </span>
        </div>
        {view.error ? <p className="lending-notice" role="status">{view.error}</p>
          : !view.config ? null
          : !view.config.connected ? <p className="lending-notice" role="status">The chain provider is unavailable.</p>
          : !view.config.deployment && <p className="lending-notice" role="status">The lending pool has not been deployed on this network.</p>}
        {page === "markets" ? <Markets view={view} /> : page === "borrow" ? <>
          <div className="lending-columns"><BorrowTicket {...props} preview={route === "preview" && !session} /><div className="panel-stack"><FeedDetails view={view} /><Terms /></div></div>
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
