import type { BuiltTx } from "@meshsdk/core";
import React, { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PRICE_SCALE, settlePosition, type DweltMarket, type Offer, type Position, type PriceReading, type Side } from "../src/index.js";
import { PriceChart } from "./price-chart";
import { ada, amount, connectMarket, enableWallet, explorer, getConfig, leverageText, markText, pnl, relativeTime, share, shorten, units, wallets, type DemoConfig, type MarketConnection, type Session } from "./market";
import "./styles.css";

const pages = { trade: "Trade", lp: "LP", oracle: "Oracle" } as const;
type Page = keyof typeof pages;
type MarketState = { reading: PriceReading | null; offers: Offer[]; positions: Position[] };
type Action = (market: DweltMarket) => Promise<BuiltTx>;
const emptyMarket: MarketState = { reading: null, offers: [], positions: [] };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function currentPage(): Page {
  const hash = window.location.hash.slice(1);
  return hash === "lp" || hash === "oracle" ? hash : "trade";
}

function Status({ reading, connected }: { reading: PriceReading | null; connected?: boolean }) {
  const status = reading?.status ?? (connected ? "waiting" : "offline");
  return <span className={`feed-status ${status}`}><i />{status === "live" ? "Feed live" : status === "thin" ? "Low depth" : status === "waiting" ? "Waiting for feed" : status}</span>;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return <div className="metric"><span>{label}</span><strong>{children}</strong></div>;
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

function Trade({ data, symbol, decimals, windowMs, owner, busy, enabled, now, run, openWallet }: {
  data: MarketState; symbol: string; decimals: number; owner?: string; busy: boolean;
  enabled: boolean; windowMs: number; now: number; run: (action: Action, label: string) => void; openWallet: () => void;
}) {
  const { reading, offers, positions } = data;
  const [side, chooseSide] = useState<Side>("long");
  const [sizeInput, setSize] = useState("");
  const [marginInput, setMargin] = useState("");
  const [amending, amend] = useState<string>();
  const [extraMargin, setExtraMargin] = useState("");
  const size = amount(sizeInput, decimals);
  const margin = ada(marginInput);
  const mark = reading?.twap ?? null;
  const notional = size && mark ? size * mark / PRICE_SCALE : null;
  const reserve = offers.reduce((total, offer) => total + offer.reserve, 0n);
  const matching = size && mark && notional ? offers.filter((offer) => size * mark <= offer.reserve * PRICE_SCALE) : [];
  const quote = matching.find((offer) => offer.owner !== owner) ?? matching[0];
  // The smallest valid mark is one scaled price unit.
  const floorPnl = quote && size && mark && margin
    ? settlePosition({ side, size, entryPrice: mark, margin, reserve: quote.reserve }, 1n).pnl : null;
  const maxProfit = side === "long" ? quote?.reserve : floorPnl;
  const maxLoss = side === "short" ? margin : floorPnl === null ? null : -floorPnl;
  const ownPositions = positions.filter((position) => position.trader === owner);
  const live = reading?.status === "live";
  const tradeReason = !owner ? "Connect wallet to trade" : !live ? "Waiting for a fresh price" : !size || !margin ? "Enter size and margin" : !quote ? "No matching liquidity" : null;

  function open(event: FormEvent) {
    event.preventDefault();
    if (!owner) { openWallet(); return; }
    if (!quote || !size || !margin || tradeReason) return;
    run((market) => market.openPosition(quote, { side, size, margin }), "Position opened");
  }

  return <main className="trade-layout">
    <section className="market-column">
      <div className="market-header">
        <div className="market-identity"><span className="market-icon" aria-hidden="true">{symbol.slice(0, 1)}</span><div><h1>{symbol}/ADA</h1><span>Isolated perpetual</span></div></div>
        <div className="metrics">
          <Metric label="Dwelt mark">{markText(mark, decimals)}</Metric>
          <Metric label="Pool spot">{markText(reading?.spot, decimals)}</Metric>
          <Metric label="Available liquidity">{units(reserve)} ADA</Metric>
          <Metric label="Last observation">{reading ? relativeTime(reading.lastObservationMs, now) : "—"}</Metric>
        </div>
      </div>
      <PriceChart reading={reading} symbol={symbol} baseDecimals={decimals} windowMs={windowMs} />
    </section>

    <aside className="order-panel">
      <div className="panel-heading"><h2>Trade</h2><span>Market</span></div>
      <form className="order-form" onSubmit={open}>
        <div className="side-picker" aria-label="Position direction">
          <button type="button" className={`long ${side === "long" ? "active" : ""}`} aria-pressed={side === "long"} onClick={() => chooseSide("long")}>Long</button>
          <button type="button" className={`short ${side === "short" ? "active" : ""}`} aria-pressed={side === "short"} onClick={() => chooseSide("short")}>Short</button>
        </div>
        <label className="ticket-field">Size<div><input value={sizeInput} onChange={(event) => setSize(event.target.value)} inputMode="decimal" placeholder="0.00" /><span>{symbol}</span></div></label>
        <label className="ticket-field">Margin<div><input value={marginInput} onChange={(event) => setMargin(event.target.value)} inputMode="decimal" placeholder="0.00" /><span>ADA</span></div></label>
        <div className="order-details">
          <Metric label="Entry price">{mark === null ? "—" : `${markText(mark, decimals)} ADA`}</Metric>
          <Metric label="Position value">{notional === null ? "—" : `${units(notional)} ADA`}</Metric>
          <Metric label="Entry leverage">{leverageText(size, mark, margin)}</Metric>
          {quote?.owner === owner && owner && <Metric label="Counterparty">Your LP offer</Metric>}
          <Metric label="Max profit">{maxProfit == null ? "—" : `${units(maxProfit)} ADA`}</Metric>
          <Metric label="Max loss">{maxLoss == null ? "—" : `${units(maxLoss)} ADA`}</Metric>
        </div>
        <button className="primary-button" disabled={busy || Boolean(owner && (!enabled || tradeReason))}>{busy ? "Transaction in progress…" : tradeReason ?? `Open ${side}`}</button>
      </form>
    </aside>

    <section className="positions-panel">
      <div className="panel-heading"><h2>Positions</h2><span>{owner ? ownPositions.length : null}</span></div>
      {ownPositions.length ? <div className="table-scroll"><table><thead><tr><th>Market</th><th>Side</th><th>Size</th><th>Entry</th><th>Margin</th><th title="Entry value divided by current margin">Leverage on margin</th><th>Unrealized P&L</th><th>Actions</th></tr></thead><tbody>
        {ownPositions.map((position) => {
          const id = share(position.utxo.input);
          const profit = mark === null ? null : pnl(position, mark);
          return <React.Fragment key={id}><tr>
            <td>{symbol}/ADA</td><td className={position.side === "long" ? "positive" : "negative"}>{position.side === "long" ? "Long" : "Short"}</td>
            <td>{units(position.size, decimals)} {symbol}</td><td>{markText(position.entryPrice, decimals)}</td>
            <td>{units(position.margin)} ADA</td><td>{leverageText(position.size, position.entryPrice, position.margin)}</td>
            <td className={profit === null ? "" : profit >= 0n ? "positive" : "negative"}>{profit === null ? "—" : `${profit > 0n ? "+" : ""}${units(profit)} ADA`}</td>
            <td className="table-actions"><button className="text-button" type="button" disabled={busy} onClick={() => { amend(amending === id ? undefined : id); setExtraMargin(""); }}>Add margin</button>
              <button className="secondary-button" type="button" disabled={!enabled || busy || !live} onClick={() => run((market) => market.closePosition(position), "Position closed")}>Close</button></td>
          </tr>{amending === id && <tr><td colSpan={8}><form className="inline-form" onSubmit={(event) => {
            event.preventDefault();
            const value = ada(extraMargin);
            if (value) run((market) => market.addMargin(position, value), "Margin added");
          }}><label>Additional margin <input inputMode="decimal" placeholder="0.00 ADA" value={extraMargin} onChange={(event) => setExtraMargin(event.target.value)} /></label>
            <button type="submit" className="secondary-button" disabled={!enabled || busy || !ada(extraMargin)}>Confirm</button></form></td></tr>}</React.Fragment>;
        })}
      </tbody></table></div> : <div className="empty-panel">{owner ? "No open positions" : "Connect your wallet to view positions"}</div>}
    </section>
  </main>;
}

function Liquidity({ data, owner, enabled, busy, run, openWallet }: {
  data: MarketState; owner?: string; enabled: boolean; busy: boolean; run: (action: Action, label: string) => void; openWallet: () => void;
}) {
  const [input, setInput] = useState("");
  const reserve = ada(input);
  const mine = data.offers.filter((offer) => offer.owner === owner);
  const filled = data.positions.filter((position) => position.lp === owner).reduce((sum, position) => sum + position.reserve, 0n);
  const available = data.offers.reduce((sum, offer) => sum + offer.reserve, 0n);

  return <main className="workspace">
    <header className="workspace-header"><h1>Liquidity</h1><div className="metrics"><Metric label="Available liquidity">{units(available)} ADA</Metric>
      <Metric label="Your liquidity in use">{owner ? `${units(filled)} ADA` : "—"}</Metric></div></header>
    <div className="workspace-columns">
      <section className="panel"><div className="panel-heading"><h2>Your offers</h2><span>{owner ? mine.length : ""}</span></div>
        {mine.length ? <div className="table-scroll"><table><thead><tr><th>Offer</th><th>Available</th><th>Action</th></tr></thead><tbody>{mine.map((offer) => <tr key={share(offer.utxo.input)}>
          <td className="muted">{shorten(offer.utxo.input.txHash)}#{offer.utxo.input.outputIndex}</td><td>{units(offer.reserve)} ADA</td>
          <td><button className="secondary-button" disabled={!enabled || busy} type="button" onClick={() => run((market) => market.withdrawOffer(offer), "Liquidity withdrawn")}>Withdraw</button></td>
        </tr>)}</tbody></table></div> : <div className="empty-panel">{owner ? "No unfilled offers" : "Connect your wallet to view offers"}</div>}</section>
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
  </main>;
}

function Oracle({ reading, symbol, decimals, windowMs, now, enabled, busy, owner, run }: {
  reading: PriceReading | null; symbol: string; decimals: number; now: number; enabled: boolean;
  windowMs: number; busy: boolean; owner?: string; run: (action: Action, label: string) => void;
}) {
  const eligible = reading && reading.asOfMs >= reading.nextObservationMs;
  return <main className="workspace oracle-page">
    <header className="workspace-header"><h1>Oracle</h1><Status reading={reading} connected={enabled} /></header>
    <div className="metrics oracle-metrics">
      <Metric label="Dwelt mark">{markText(reading?.twap, decimals)}</Metric><Metric label="Confirmed sample">{markText(reading?.price, decimals)}</Metric>
      <Metric label="Pool spot">{markText(reading?.spot, decimals)}</Metric><Metric label="Observed depth">{reading ? `${units(reading.depth)} ADA` : "—"}</Metric>
      <Metric label="Last observation">{reading ? relativeTime(reading.lastObservationMs, now) : "—"}</Metric>
      <Metric label="Lookback">{reading ? `${Number(reading.windowMs) / 1000}s` : "—"}</Metric>
      <Metric label="Observations">{reading?.observations.toString() ?? "—"}</Metric>
      <Metric label="Next observation">{eligible ? "Ready" : reading ? new Date(Number(reading.nextObservationMs)).toLocaleTimeString() : "—"}</Metric>
    </div>
    <PriceChart reading={reading} symbol={symbol} baseDecimals={decimals} windowMs={windowMs} />
    <div className="oracle-actions"><button type="button" className="secondary-button" disabled={!owner || !enabled || busy || !eligible || reading?.status === "paused"}
      onClick={() => run((market) => market.observe(), "Observation confirmed")}>Submit observation</button></div>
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
    async function poll() {
      const state = await Promise.allSettled([market.readPrice(), market.listOffers(), market.listPositions()]);
      if (!active) return;
      const [reading, offers, positions] = state;
      const failed = state.find((item) => item.status === "rejected");
      failSetup(failed ? message(failed.reason) : undefined);
      setData({
        reading: reading.status === "fulfilled" ? reading.value : null,
        offers: offers.status === "fulfilled" ? offers.value : [],
        positions: positions.status === "fulfilled" ? positions.value : [],
      });
      timer = window.setTimeout(poll, 3500);
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [connection, refresh]);

  async function connect(name: string) {
    try { setSession(await enableWallet(name)); setNotice(undefined); }
    catch (error) { setNotice({ label: message(error), error: true }); }
  }

  async function run(action: Action, label: string) {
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
  const symbol = config?.deployment?.baseSymbol ?? "DWLT";
  const decimals = config?.deployment?.baseDecimals ?? 6;
  const windowMs = config?.deployment?.windowMs ?? 60_000;
  const owner = session?.paymentKey;
  const txUrl = notice?.hash ? explorer(config?.network, notice.hash) : null;

  return <>
    <header className="app-header">
      <a className="brand" href="/demo" aria-label="Dwelt Trade"><span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong></a>
      <nav aria-label="Demo navigation">{Object.entries(pages).map(([id, name]) =>
        <a key={id} href={`/demo#${id}`} aria-current={page === id ? "page" : undefined}>{name}</a>,
      )}</nav>
      <div className="header-actions"><span className="network">{config?.network ?? "testnet"}</span><Status reading={data.reading} connected={enabled} />
        <WalletMenu session={session} shown={walletMenuOpen} show={setWalletMenuOpen} onConnect={connect} onDisconnect={() => setSession(null)} /></div>
    </header>
    {setupError && <p className="system-message" role="status">{setupError}</p>}
    {page === "trade" && <Trade data={data} symbol={symbol} decimals={decimals} windowMs={windowMs} enabled={enabled} now={now} owner={owner} busy={busy} run={run} openWallet={openWallet} />}
    {page === "lp" && <Liquidity data={data} owner={owner} enabled={enabled} busy={busy} run={run} openWallet={openWallet} />}
    {page === "oracle" && <Oracle reading={data.reading} symbol={symbol} decimals={decimals} windowMs={windowMs} now={now} enabled={enabled} busy={busy} owner={owner} run={run} />}
    {notice && <div className={`toast${notice.error ? " toast-error" : ""}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.label}</span>{txUrl ? <a href={txUrl} target="_blank" rel="noreferrer">View transaction ↗</a> : notice.hash && <code>{shorten(notice.hash)}</code>}
      <button type="button" aria-label="Dismiss message" onClick={() => setNotice(undefined)}>×</button></div>}
  </>;
}

if (window.location.pathname === "/") window.history.replaceState(null, "", `/demo${window.location.search}${window.location.hash}`);
createRoot(document.getElementById("root")!).render(<App />);
