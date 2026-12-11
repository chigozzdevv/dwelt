import React, { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { PRICE_SCALE, liquidationPrice, type Offer, type Position, type PriceReading, type Side } from "../src/index.js";
import { PriceChart, type MarkPoint } from "./price-chart";
import { activeMark, ada, amount, connectMarket, enableWallet, explorer, getConfig, isLive, leverageText, marketView, markText, payoutLimits, readingAt, relativeTime, share, shorten, units, wallets, type DemoConfig, type MarketConnection, type MarketView, type RunAction, type Session } from "./market";
import { FeedStatus, Metric, Oracle } from "./oracle";
import { Positions } from "./positions";
import "./styles.css";

const pages = { trade: "Trade", lp: "LP", oracle: "Oracle" } as const;
type Page = keyof typeof pages;
type MarketState = { reading: PriceReading | null; offers: Offer[] | null; positions: Position[] | null; marks: MarkPoint[]; provenOutage: boolean };
const emptyMarket: MarketState = { reading: null, offers: null, positions: null, marks: [], provenOutage: false };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function currentPage(): Page {
  const hash = window.location.hash.slice(1);
  return hash === "lp" || hash === "oracle" ? hash : "trade";
}

function WalletMenu({ session, shown, show, onConnect, onDisconnect }: {
  session: Session | null; shown: boolean; show: (open: boolean) => void; onConnect: (name: string) => void; onDisconnect: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shown) list.current?.focus(); }, [shown]);
  const available = shown ? wallets() : [];
  return <div className="wallet-menu">
    <button ref={trigger} className="wallet-button" type="button" aria-controls="wallet-options" aria-expanded={shown} onClick={() => show(!shown)}>
      <span className="wallet-icon" aria-hidden="true">◫</span>{session ? shorten(session.address) : "Connect wallet"}
    </button>
    {shown && <div id="wallet-options" className="wallet-list" ref={list} tabIndex={-1} aria-label="Wallet options" role="region" onKeyDown={(event) => {
      if (event.key === "Escape") { show(false); trigger.current?.focus(); }
    }}>
      {session ? <button type="button" onClick={() => { onDisconnect(); show(false); }}>Disconnect wallet</button>
        : available.length ? available.map((option) => <button key={option.id} type="button" onClick={() => { onConnect(option.id); show(false); }}>
          {option.icon && <img src={option.icon} alt="" />}{option.name}</button>)
          : <p>No Cardano wallet detected.</p>}
    </div>}
  </div>;
}

function Trade({ data, view, owner, busy, enabled, now, run, openWallet }: {
  data: MarketState; view: MarketView; owner?: string; busy: boolean;
  enabled: boolean; now: number; run: RunAction; openWallet: () => void;
}) {
  const { reading, offers, positions } = data;
  const [side, chooseSide] = useState<Side>("long");
  const [sizeInput, setSize] = useState("");
  const [marginInput, setMargin] = useState("");
  const size = amount(sizeInput, view.decimals);
  const margin = ada(marginInput);
  const mark = activeMark(view, reading);
  const live = isLive(view, reading);
  const usd = view.usd;
  const scaledValue = size && mark ? size * mark : null;
  const notional = scaledValue === null ? null : scaledValue / PRICE_SCALE;
  const exposure = usd ? size : notional;
  const available = offers?.reduce((total, offer) => total + offer.reserve, 0n);
  const matching = offers?.filter((offer) => scaledValue !== null && exposure && exposure > 0n &&
    (usd ? exposure <= offer.reserve : scaledValue <= offer.reserve * PRICE_SCALE)) ?? [];
  const quote = matching.find((offer) => offer.owner !== owner) ?? matching[0];
  const preview = size && mark && margin ? { side, size, entryPrice: mark, margin } : null;
  const limits = preview && quote ? payoutLimits({ ...preview, reserve: quote.reserve }, Boolean(usd)) : null;
  const threshold = preview && usd ? liquidationPrice(preview, usd.maintenanceBps) : null;
  const underMargined = usd && size && margin && (size > margin * BigInt(usd.maxLeverage) || margin * 10_000n <= size * BigInt(usd.maintenanceBps));
  const tradeReason = !owner ? "Connect wallet to trade" : !live ? "Waiting for a fresh price" : !size || !margin ? "Enter size and margin"
    : underMargined ? "Increase margin" : !quote ? "No matching liquidity" : null;

  function open(event: FormEvent) {
    event.preventDefault();
    if (!owner) { openWallet(); return; }
    if (!quote || !size || !margin || tradeReason) return;
    run((market) => market.openPosition(quote, { side, size, margin }), "Position opened");
  }

  return <main className="trade-layout">
    <section className="market-column">
      <div className="market-header">
        <div className="market-identity"><span className="market-icon" aria-hidden="true">{view.base.slice(0, 1)}</span><div><h1>{view.pair}</h1><span>{view.fixture ? "Local fixture · Isolated perpetual" : "Isolated perpetual"}</span></div></div>
        <div className="metrics">
          <Metric label={`Dwelt mark (${view.quote})`}>{markText(mark, view.decimals)}</Metric>
          <Metric label={usd ? `Pool spot (${view.stable})` : "Pool spot"}>{markText(reading?.spot, view.decimals)}</Metric>
          <Metric label="Available liquidity">{available == null ? "—" : `${units(available)} ADA`}</Metric>
          <Metric label="Last observation">{reading ? relativeTime(reading.lastObservationMs, now) : "—"}</Metric>
        </div>
        <div className="mobile-health"><FeedStatus reading={reading} connected={enabled} view={view} /></div>
      </div>
      <PriceChart key={view.pair} reading={reading} pair={view.pair} baseDecimals={view.decimals} windowMs={view.windowMs} observedMarks={usd ? data.marks : undefined} />
    </section>

    <aside className="order-panel">
      <div className="panel-heading"><h2>Trade</h2><span>Market</span></div>
      <form className="order-form" onSubmit={open}>
        <div className="side-picker" aria-label="Position direction">
          <button type="button" className={`long ${side === "long" ? "active" : ""}`} aria-pressed={side === "long"} onClick={() => chooseSide("long")}>Long</button>
          <button type="button" className={`short ${side === "short" ? "active" : ""}`} aria-pressed={side === "short"} onClick={() => chooseSide("short")}>Short</button>
        </div>
        <label className="ticket-field">Size<div><input value={sizeInput} onChange={(event) => setSize(event.target.value)} inputMode="decimal" placeholder="0.00" /><span>{view.base}</span></div></label>
        <label className="ticket-field">Margin<div><input value={marginInput} onChange={(event) => setMargin(event.target.value)} inputMode="decimal" placeholder="0.00" /><span>ADA</span></div></label>
        <div className="order-details">
          <Metric label="Entry price">{mark === null ? "—" : `${markText(mark, view.decimals)} ${view.quote}`}</Metric>
          <Metric label="Position value">{notional === null ? "—" : `${units(notional)} ${view.quote}`}</Metric>
          <Metric label="Entry leverage">{leverageText(size, usd ? PRICE_SCALE : mark, margin)}{usd && ` / ${usd.maxLeverage}× max`}</Metric>
          {usd && <Metric label="Liquidation price (USD)">{!preview || underMargined ? "—" : threshold === null ? "None" : markText(threshold, 6)}</Metric>}
          {quote?.owner === owner && owner && <Metric label="Counterparty">Your LP offer</Metric>}
          <Metric label="Max profit">{limits ? `${units(limits.profit)} ADA` : "—"}</Metric>
          <Metric label="Max loss">{limits ? `${units(limits.loss)} ADA` : "—"}</Metric>
        </div>
        <button className="primary-button" disabled={busy || Boolean(owner && (!enabled || tradeReason))}>{busy ? "Transaction in progress…" : tradeReason ?? `Open ${side}`}</button>
      </form>
    </aside>

    <Positions view={view} positions={positions} reading={reading} owner={owner} busy={busy} provenOutage={data.provenOutage} run={run} openWallet={openWallet} />
  </main>;
}

function Liquidity({ data, view, owner, enabled, busy, run, openWallet }: {
  data: MarketState; view: MarketView; owner?: string; enabled: boolean; busy: boolean; run: RunAction; openWallet: () => void;
}) {
  const [input, setInput] = useState("");
  const reserve = ada(input);
  const mine = data.offers?.filter((offer) => offer.owner === owner);
  const filled = data.positions?.filter((position) => position.lp === owner).reduce((sum, position) => sum + position.reserve, 0n);
  const available = data.offers?.reduce((sum, offer) => sum + offer.reserve, 0n);

  return <main className="workspace">
    <header className="workspace-header"><h1>Liquidity</h1><div className="metrics"><Metric label="Available liquidity">{available == null ? "—" : `${units(available)} ADA`}</Metric>
      <Metric label="Your liquidity in use">{owner && filled != null ? `${units(filled)} ADA` : "—"}</Metric></div></header>
    <div className="workspace-columns">
      <section className="panel"><div className="panel-heading"><h2>Your offers</h2><span>{owner ? mine?.length : ""}</span></div>
        {mine?.length ? <div className="table-scroll"><table><thead><tr><th>Offer</th><th>Available</th><th>Action</th></tr></thead><tbody>{mine.map((offer) => <tr key={share(offer.utxo.input)}>
          <td className="muted">{shorten(offer.utxo.input.txHash)}#{offer.utxo.input.outputIndex}</td><td>{units(offer.reserve)} ADA</td>
          <td><button className="secondary-button" disabled={!enabled || busy} type="button" onClick={() => run((market) => market.withdrawOffer(offer), "Liquidity withdrawn")}>Withdraw</button></td>
        </tr>)}</tbody></table></div> : <div className="empty-panel">{!owner ? "Connect your wallet to view offers" : mine ? "No unfilled offers" : "Offers unavailable"}</div>}</section>
      <section className="panel"><div className="panel-heading"><h2>Add liquidity</h2></div>
        <form className="order-form" onSubmit={(event) => {
          event.preventDefault();
          if (!owner) { openWallet(); return; }
          if (reserve) run((market) => market.createOffer(reserve), "Liquidity available");
        }}>
          <label className="ticket-field">Offer amount<div><input inputMode="decimal" value={input} onChange={(event) => setInput(event.target.value)} placeholder="0.00" /><span>ADA</span></div></label>
          <p className="field-note">A matched offer backs one position until it closes.</p>
          <button className="primary-button" disabled={busy || Boolean(owner && (!reserve || !enabled))}>{owner ? "Add liquidity" : "Connect wallet to add liquidity"}</button>
        </form></section>
    </div>
    {view.usd && <Positions view={view} positions={data.positions} reading={data.reading} owner={owner} busy={busy} provenOutage={data.provenOutage} run={run} openWallet={openWallet} lp />}
  </main>;
}

function App() {
  const [page, setPage] = useState(currentPage);
  const [config, setConfig] = useState<DemoConfig>();
  const [connection, setConnection] = useState<MarketConnection>();
  const [session, setSession] = useState<Session | null>(null);
  const [walletMenuOpen, setWalletMenuOpen] = useState(false);
  const openWallet = () => setWalletMenuOpen(true);
  const [data, setData] = useState<MarketState>(emptyMarket);
  const [setupError, failSetup] = useState<string>();
  const [notice, setNotice] = useState<{ label: string; hash?: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [refresh, refreshMarket] = useState(0);
  const [now, setNow] = useState(Date.now);
  const submitting = useRef(false);
  const history = useRef<{ market: string; marks: MarkPoint[] }>({ market: "", marks: [] });

  useEffect(() => {
    const handlePage = () => setPage(currentPage());
    window.addEventListener("hashchange", handlePage);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { window.removeEventListener("hashchange", handlePage); window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    let active = true;
    let timer: number;
    setConnection(undefined);
    async function configure() {
      try {
        const selected = await getConfig();
        if (!active) return;
        setConfig(selected);
        const client = await connectMarket(selected, session?.wallet);
        if (active) { failSetup(undefined); setConnection(client); }
      } catch (error) {
        if (active) { failSetup(message(error)); setConnection(undefined); timer = window.setTimeout(configure, 8000); }
      }
    }
    void configure();
    return () => { active = false; window.clearTimeout(timer); };
  }, [session]);

  useEffect(() => {
    if (!connection) { setData(emptyMarket); return; }
    let active = true;
    let timer: number;
    const market = connection.market;
    const marketKey = `${connection.network}/${market.address}`;
    if (history.current.market !== marketKey) history.current = { market: marketKey, marks: [] };
    const view = marketView(market.deployment);
    async function poll() {
      const state = await Promise.allSettled([market.readPrice(), market.listOffers(), market.listPositions()]);
      if (!active) return;
      const [reading, offers, positions] = state;
      const failed = state.find((item) => item.status === "rejected");
      failSetup(failed ? message(failed.reason) : undefined);
      const price = readingAt(view, reading.status === "fulfilled" ? reading.value : null, Date.now());
      const usdMark = price?.usd?.twap;
      const marks = history.current.marks;
      if (price?.status === "live" && price.usd?.status === "live" && usdMark != null &&
          (marks.length === 0 || price.asOfMs > marks[marks.length - 1].at)) {
        history.current.marks = [...marks.slice(-1439), { at: price.asOfMs, value: usdMark }];
      }
      const provenOutage = !price && market.deployment.usd
        ? await market.oracle.outageProof().then(() => true, () => false) : false;
      if (!active) return;
      setData({ reading: price, marks: history.current.marks, provenOutage,
        offers: offers.status === "fulfilled" ? offers.value : null,
        positions: positions.status === "fulfilled" ? positions.value : null });
      timer = window.setTimeout(poll, 3500);
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [connection, refresh]);

  async function connect(name: string) {
    try { setSession(await enableWallet(name)); setNotice(undefined); }
    catch (error) { setNotice({ label: message(error), error: true }); }
  }

  async function run(action: Parameters<RunAction>[0], label: string) {
    if (!session || !connection || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice({ label: "Approve the transaction in your wallet" });
    let hash: string | undefined;
    try {
      const built = await action(connection.market);
      await built.sign();
      await built.submit();
      const txHash = built.txHash;
      hash = txHash;
      setNotice({ label: "Waiting for confirmation", hash });
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          if ((await connection.provider.fetchUTxOs(txHash)).length) {
            setNotice({ label, hash });
            return;
          }
        } catch { /* The indexer may still be catching up. */ }
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
      }
      setNotice({ label: "Submitted · confirmation pending", hash });
    } catch (error) {
      setNotice({ label: message(error), hash, error: true });
    } finally {
      submitting.current = false;
      setBusy(false);
      refreshMarket((value) => value + 1);
    }
  }

  const enabled = Boolean(connection);
  const view = marketView(config?.deployment);
  const visible = { ...data, reading: readingAt(view, data.reading, now) };
  const owner = session?.paymentKey;
  const txUrl = notice?.hash ? explorer(config?.network, notice.hash) : null;

  return <>
    <header className="app-header">
      <a className="brand" href="/demo" aria-label="Dwelt Trade"><span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong></a>
      <nav aria-label="Demo navigation">{Object.entries(pages).map(([id, name]) =>
        <a key={id} href={`/demo#${id}`} aria-current={page === id ? "page" : undefined}>{name}</a>,
      )}</nav>
      <div className="header-actions"><span className="network">{config?.network ?? "testnet"}</span><FeedStatus reading={visible.reading} connected={enabled} view={view} />
        <WalletMenu session={session} shown={walletMenuOpen} show={setWalletMenuOpen} onConnect={connect} onDisconnect={() => setSession(null)} /></div>
    </header>
    {setupError && <p className="system-message" role="status">{setupError}</p>}
    {page === "trade" && <Trade data={visible} view={view} enabled={enabled} now={now} owner={owner} busy={busy} run={run} openWallet={openWallet} />}
    {page === "lp" && <Liquidity data={visible} view={view} owner={owner} enabled={enabled} busy={busy} run={run} openWallet={openWallet} />}
    {page === "oracle" && <Oracle reading={visible.reading} marks={visible.marks} view={view} network={config?.network} enabled={enabled} busy={busy} owner={owner} run={run} openWallet={openWallet} />}
    {notice && <div className={`toast${notice.error ? " toast-error" : ""}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.label}</span>{txUrl ? <a href={txUrl} target="_blank" rel="noreferrer">View transaction ↗</a> : notice.hash && <code>{shorten(notice.hash)}</code>}
      <button type="button" aria-label="Dismiss message" onClick={() => setNotice(undefined)}>×</button></div>}
  </>;
}

if (window.location.pathname === "/") window.history.replaceState(null, "", `/demo${window.location.search}${window.location.hash}`);
createRoot(document.getElementById("root")!).render(<App />);
