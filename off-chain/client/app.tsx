import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DirectOracle, type Offer, type Position, type PriceReading } from "../src/index.js";
import { PriceChart, type MarkPoint } from "./price-chart";
import { activeMark, ada, connectMarket, enableWallet, explorer, getConfig, marketView, markText, readingAt, relativeTime, share, shorten, units, wallets, type DemoConfig, type MarketConnection, type MarketView, type RunAction, type Session } from "./market";
import { Metric, Oracle } from "./oracle";
import { Positions } from "./positions";
import { TradeTicket } from "./trade-ticket";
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
  const { usd } = view;
  const mark = activeMark(view, reading);
  const pool = reading?.kind === "direct" ? null : reading;
  const spot = usd ? pool?.usd?.spot : pool?.spot;
  const observed = reading?.kind === "direct" ? reading.feed?.observedAtMs : pool?.lastObservationMs;
  const largestOffer = offers?.reduce((largest, offer) => offer.reserve > largest ? offer.reserve : largest, 0n);

  return <main className="trade-layout">
    <section className="market-column">
      <div className="market-header">
        <div className="market-identity">
          {view.base && <span className="market-icon" aria-hidden="true">{view.base.slice(0, 1)}</span>}
          <h1>{view.pair}</h1>
        </div>
        <div className="metrics">
          <Metric label={`Dwelt mark (${view.quote})`}>{markText(mark, view.decimals)}</Metric>
          <a href="#oracle" className="metric price-feed"><span>Price feed</span><strong>Dwelt V1</strong></a>
          {!view.direct && <Metric label={`Pool spot (${view.quote})`}>{markText(spot, view.decimals)}</Metric>}
          <Metric label="Largest LP offer">{largestOffer == null ? "—" : `${units(largestOffer)} ADA`}</Metric>
          <Metric label={view.direct ? "Report observed" : "Pool observed"}>{observed == null ? "—" : relativeTime(observed, now)}</Metric>
        </div>
      </div>
      <PriceChart key={view.pair} reading={reading} pair={view.pair} direct={view.direct} baseDecimals={view.decimals} windowMs={view.windowMs} observedMarks={usd ? data.marks : undefined} />
    </section>

    <TradeTicket key={view.pair} view={view} offers={offers} mark={mark} owner={owner} busy={busy} enabled={enabled} run={run} openWallet={openWallet} />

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
  const history = useRef({ market: "", marks: [] as MarkPoint[], loaded: false });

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
    if (!connection) return;
    const { market } = connection;
    const key = `${connection.network}/${market.address}`;
    if (history.current.market !== key) history.current = { market: key, marks: [], loaded: false };
    const archive = history.current;
    const oracle = market.oracle;
    if (!(oracle instanceof DirectOracle) || archive.loaded) return;

    const controller = new AbortController();
    let timer: number;
    let retryMs = 8_000;
    function append(published: MarkPoint[]) {
      const byTime = new Map(archive.marks.map(point => [point.at, point]));
      for (const point of published) byTime.set(point.at, point);
      if (byTime.size === archive.marks.length) return;
      archive.marks = [...byTime.values()].sort((a, b) => Number(a.at - b.at)).slice(-1440);
      setData(data => ({ ...data, marks: archive.marks }));
    }
    async function load(oracle: DirectOracle) {
      const points = await oracle.history(append, controller.signal).catch(() => []);
      if (controller.signal.aborted) return;
      if (points.length) { archive.loaded = true; return; }
      timer = window.setTimeout(() => void load(oracle), retryMs);
      retryMs = Math.min(retryMs * 2, 60_000);
    }
    void load(oracle);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [connection]);

  useEffect(() => {
    if (!connection) { setData(emptyMarket); return; }
    let active = true;
    let timer: number;
    const market = connection.market;
    const view = marketView(market.deployment);
    async function poll() {
      const state = await Promise.allSettled([market.readPrice(), market.listOffers(), market.listPositions()]);
      if (!active) return;
      const [reading, offers, positions] = state;
      const failed = state.find((item) => item.status === "rejected");
      failSetup(failed ? message(failed.reason) : undefined);
      const price = readingAt(view, reading.status === "fulfilled" ? reading.value : null, Date.now());
      const usdMark = view.usd ? activeMark(view, price) : null;
      const observed = price?.kind === "direct" ? price.feed?.observedAtMs : price?.asOfMs;
      const marks = history.current.marks;
      if (usdMark != null && observed != null && (marks.length === 0 || observed > marks[marks.length - 1].at)) {
        history.current.marks = [...marks.slice(-1439), { at: observed, value: usdMark }];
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
        <a key={id} href={`#${id}`} aria-current={page === id ? "page" : undefined}>{name}</a>,
      )}</nav>
      <div className="header-actions">
        <WalletMenu session={session} shown={walletMenuOpen} show={setWalletMenuOpen} onConnect={connect} onDisconnect={() => setSession(null)} />
      </div>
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
