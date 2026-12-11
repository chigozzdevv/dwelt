import { useEffect, useState, type ReactNode } from "react";
import type { DirectPriceReading, PriceReading } from "../src/index.js";
import { activeMark, explorer, markText, shorten, timestamp, units, type DemoConfig, type MarketView, type RunAction } from "./market";
import { PriceChart, type MarkPoint } from "./price-chart";

function FeedStatus({ reading, connected, view }: { reading: PriceReading | null; connected: boolean; view: MarketView }) {
  const pooledUsd = view.usd && reading?.kind !== "direct";
  const fx = reading?.kind === "direct" ? undefined : reading?.usd?.status;
  const status = pooledUsd && reading?.status === "live" && fx !== "live" ? `FX ${fx ?? "missing"}` : reading?.status ?? (connected ? "waiting" : "offline");
  return <span className={`feed-status ${status}`}><i />{status === "thin" ? "Low depth" : status === "waiting" ? "Waiting for feed" : status}</span>;
}

export function Metric({ label, children }: { label: string; children: ReactNode }) {
  return <div className="metric"><span>{label}</span><strong>{children}</strong></div>;
}

function OutputRef({ value, network }: { value?: string | null; network?: DemoConfig["network"] | "mainnet" }) {
  if (!value) return <>—</>;
  const [hash, index] = value.split("#");
  const url = network === "mainnet" ? `https://cardanoscan.io/transaction/${hash}` : explorer(network, hash);
  return url ? <a href={url} target="_blank" rel="noreferrer" title={value}>{shorten(hash)}#{index} ↗</a>
    : <span className="output-ref" title={value}>{shorten(hash)}#{index}</span>;
}

type MainnetComparison = { confirmedAt: string; output: string; spot: string };

function CardanoComparison() {
  const [reading, setReading] = useState<MainnetComparison>();
  useEffect(() => {
    let active = true;
    let timer: number;
    async function update() {
      try {
        const response = await fetch("/api/demo/cardano-pool", { cache: "no-store" });
        if (!response.ok) throw new Error("Cardano pool unavailable.");
        const data = await response.json() as MainnetComparison;
        if (active) setReading(data);
      } catch { /* Keep the last confirmed comparison and its ledger timestamp. */ }
      if (active) timer = window.setTimeout(update, 30_000);
    }
    void update();
    return () => { active = false; window.clearTimeout(timer); };
  }, []);
  const time = reading ? Date.parse(reading.confirmedAt) : NaN;
  const status = !reading ? "Unavailable" : Date.now() - time > 120_000 ? "Stale" : "Recent";
  return <section className="panel source-panel">
    <div className="panel-heading"><h2>Cardano mainnet · Minswap V2</h2><span>{status}</span></div>
    <div className="metrics">
      <Metric label="ADA/USDCx spot">{reading ? markText(BigInt(reading.spot), 6) : "—"}</Metric>
      <Metric label="Pool transaction time">{Number.isFinite(time) ? timestamp(BigInt(time)) : "—"}</Metric>
      <Metric label="Pool output"><OutputRef value={reading?.output} network="mainnet" /></Metric>
    </div>
  </section>;
}

function DirectOraclePage({ reading, marks, view, network, enabled }: {
  reading: DirectPriceReading | null; marks: MarkPoint[]; view: MarketView; network?: DemoConfig["network"]; enabled: boolean;
}) {
  const feed = reading?.feed;
  return <main className="workspace oracle-page">
    <header className="workspace-header"><h1>Oracle</h1><FeedStatus view={view} reading={reading} connected={enabled} /></header>
    <section className="panel source-panel">
      <div className="panel-heading"><h2>ADA/USD publisher</h2></div>
      <div className="metrics">
        <Metric label="Dwelt mark (USD)">{markText(reading?.mark, 6)}</Metric>
        <Metric label="Oldest source trade">{timestamp(feed?.observedAtMs)}</Metric>
        <Metric label="Report expires">{timestamp(feed?.expiresAtMs)}</Metric>
        <Metric label="Report output"><OutputRef value={feed?.outRef} network={network} /></Metric>
      </div>
      {feed?.observations.length ? <div className="table-scroll"><table>
        <thead><tr><th>Exchange</th><th>ADA/USD</th><th>Trade time</th><th>Trade ID</th></tr></thead>
        <tbody>{feed.observations.map((trade) => <tr key={trade.venue}>
          <td>{{ coinbase: "Coinbase", bitstamp: "Bitstamp", kraken: "Kraken" }[trade.venue]}</td>
          <td>{units(trade.usdMicros)}</td><td>{timestamp(trade.observedAtMs)}</td><td className="muted">{trade.tradeId}</td>
        </tr>)}</tbody>
      </table></div> : feed && <div className="empty-panel">Venue evidence {feed.evidenceStatus === "invalid" ? "could not be verified" : "unavailable"}</div>}
    </section>
    <CardanoComparison />
    <PriceChart direct reading={reading} pair={view.pair} baseDecimals={6} windowMs={view.windowMs} observedMarks={marks} />
  </main>;
}

export function Oracle({ reading, marks, view, network, enabled, busy, owner, run, openWallet }: {
  reading: PriceReading | null; marks: MarkPoint[]; view: MarketView; network?: DemoConfig["network"]; enabled: boolean;
  busy: boolean; owner?: string; run: RunAction; openWallet: () => void;
}) {
  if (view.direct || reading?.kind === "direct") {
    return <DirectOraclePage reading={reading?.kind === "direct" ? reading : null} marks={marks} view={view} network={network} enabled={enabled} />;
  }
  const { usd, decimals } = view;
  const fx = reading?.usd;
  const eligible = reading && reading.asOfMs >= reading.nextObservationMs;
  const quote = usd ? view.stable : "ADA";
  const poolUnit = view.base ? `${quote}/${view.base}` : quote;
  return <main className="workspace oracle-page">
    <header className="workspace-header"><h1>Oracle</h1><FeedStatus view={view} reading={reading} connected={enabled} /></header>
    <div className="metrics oracle-metrics">
      <Metric label={`Dwelt mark (${view.quote})`}>{markText(activeMark(view, reading), decimals)}</Metric>
      <Metric label="Lookback">{reading ? `${Number(reading.windowMs) / 1000}s` : "—"}</Metric>
      <Metric label="Observations">{reading?.observations.toString() ?? "—"}</Metric>
      <Metric label="Next observation">{eligible ? "Ready" : timestamp(reading?.nextObservationMs)}</Metric>
      <Metric label="Feed output"><OutputRef value={reading?.feedOutRef} network={network} /></Metric>
    </div>
    <section className="panel source-panel"><div className="panel-heading"><h2>{view.fixture ? "Local pool fixture" : "Minswap V2 pool"}</h2><span>{reading?.status ?? "Unavailable"}</span></div>
      <div className="metrics">
        <Metric label={`Pool spot (${poolUnit})`}>{markText(reading?.spot, decimals)}</Metric>
        <Metric label={`Filtered price (${poolUnit})`}>{markText(reading?.price, decimals)}</Metric>
        <Metric label={`Pool TWAP (${poolUnit})`}>{markText(reading?.twap, decimals)}</Metric>
        <Metric label="Observed depth">{reading ? `${units(reading.depth)} ${quote}` : "—"}</Metric>
        <Metric label="Keeper observation">{timestamp(reading?.lastObservationMs)}</Metric>
        {usd && <><Metric label="Reserve change observed after">{reading?.changedAfter ? timestamp(reading.changedAfter) : "Unconfirmed"}</Metric>
          <Metric label="Sampled pool output"><OutputRef value={reading?.poolOutRef} network={network} /></Metric></>}
      </div>
    </section>
    {usd && <section className="panel source-panel"><div className="panel-heading"><h2>{view.fixtureFx ? "Local FX fixture" : "FX publisher"} · {view.stable}/USD</h2><span>{fx?.status ?? "Unavailable"}</span></div>
      <div className="metrics">
        <Metric label={`Published USD per ${view.stable}`}>{fx?.stableUsdMicros == null ? "—" : units(fx.stableUsdMicros)}</Metric>
        <Metric label="FX publication">{timestamp(fx?.observedAtMs)}</Metric><Metric label="FX expiry">{timestamp(fx?.expiresAtMs)}</Metric>
        <Metric label="FX output"><OutputRef value={fx?.outRef} network={network} /></Metric>
      </div>
    </section>}
    <PriceChart key={view.pair} reading={reading} pair={view.pair} baseDecimals={decimals} windowMs={view.windowMs} observedMarks={usd ? marks : undefined} />
    <div className="oracle-actions"><button type="button" className="secondary-button" disabled={busy || Boolean(owner && (!enabled || !eligible || reading?.status === "paused"))}
      onClick={() => { if (!owner) { openWallet(); return; } run((market) => market.observe(), "Observation confirmed"); }}>{owner ? "Submit observation" : "Connect wallet to observe"}</button></div>
  </main>;
}
