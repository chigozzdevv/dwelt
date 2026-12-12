import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useNativeFeed } from "./native-feed";
import { explorer, relativeTime, roundedUnits, shorten, units } from "./market";
import { LoadingValue, Metric, usePriceDisplay } from "./metric";
import { PriceChart } from "./price-chart";
import { Header } from "./header";
import "./styles.css";

function IdentityRow({ name, value }: { name: string; value: string }) {
  const [result, setResult] = useState("");
  const timer = useRef<number>(undefined);
  const code = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setResult("Copied");
    } catch {
      setExpanded(true);
      requestAnimationFrame(() => { if (code.current) window.getSelection()?.selectAllChildren(code.current); });
      setResult("Select to copy");
    }
    timer.current = window.setTimeout(() => setResult(""), 2000);
  }
  return <div>
    <dt>{name}</dt>
    <dd>
      <button type="button" className="identity-value" title={value} aria-expanded={expanded}
        aria-label={`${expanded ? "Shorten" : "Show full"} ${name.toLowerCase()}`} onClick={() => setExpanded(!expanded)}>
        <code ref={code}>{expanded ? value : shorten(value)}</code>
      </button>
      <button type="button" className="identity-copy" aria-label={`Copy ${name.toLowerCase()}`} onClick={copy}>
        <span role="status">{result}</span>
        <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="7" y="7" width="9" height="10" rx="2" /><path d="M12 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
        </svg>
      </button>
    </dd>
  </div>;
}

function Feeds() {
  useEffect(() => { document.title = "Price feed · Dwelt"; }, []);
  const { config, configError, reading, status, statusLabel, feedError, now } = useNativeFeed();
  const deployment = config?.feed;
  const identity = config?.nativeIdentity;
  const configuring = !config && !configError;
  const loading = status === "loading";
  const error = configError ?? feedError;
  const warming = reading?.status === "warming" && deployment
    ? reading.observations < BigInt(deployment.warmup)
      ? `Warm-up ${reading.observations}/${deployment.warmup}`
      : `Building ${Math.ceil(deployment.windowMs / 60_000)}m history`
    : null;
  const quote = deployment?.quoteSymbol ?? "ADA";
  const quoteDecimals = deployment?.quoteDecimals ?? 6;
  const price = usePriceDisplay(reading?.twap ?? reading?.price, deployment);
  const pair = deployment ? `${deployment.baseSymbol}/${quote}` : "Price feed";
  const identifiers = [
    ["Address", identity?.address], ["Policy ID", identity?.policyId],
    ["Token name", identity?.feedName], ["Pool", deployment?.poolAddress],
  ] as const;
  const transaction = reading?.feedOutRef.split("#")[0];
  const link = transaction ? explorer(config?.network, transaction) : null;
  const windowMs = reading?.effectiveWindowMs;
  const duration = !windowMs ? (status === "warming" ? "Warming up" : "—")
    : windowMs < 60_000n ? `${Number(windowMs) / 1000}s`
    : `${(Number(windowMs) / 60_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} min`;

  function quoteMetric(label: string, value?: bigint) {
    const title = value == null ? undefined : `${units(value, quoteDecimals, quoteDecimals)} ${quote}`;
    return <Metric label={label} title={title} loading={loading}>{value == null ? "—" : `${roundedUnits(value, quoteDecimals)} ${quote}`}</Metric>;
  }

  return <>
    <Header />
    <main className="feed-workspace wrap" id="content" tabIndex={-1}>
      <div className="market-identity">
        <h1>{configuring ? <LoadingValue /> : pair}</h1>
        {loading ? <LoadingValue /> : <span role="status" className={status === "live" ? "feed-state live-state" : "feed-state"}>
          <span className="visually-hidden">Status </span>{status === "warming" ? warming ?? statusLabel : statusLabel}
        </span>}
        {reading && <span className="observation-age" title={new Date(Number(reading.lastObservationMs)).toUTCString()}>
          <span className="visually-hidden">Last observation </span>{relativeTime(reading.lastObservationMs, now)}
        </span>}
        <div className="feed-units">
          {loading ? <LoadingValue /> : deployment && price.unit}
          <span className="network-label">{configuring ? <LoadingValue /> : config?.network === "devnet" ? "Local devnet" : config?.network}</span>
        </div>
      </div>
      <div className="feed-layout">
        <section className="panel history-card" aria-label="Price history">
          <div className="feed-prices" data-exact={price.exact} aria-busy={loading}>
            <Metric label={reading?.twap && status !== "live" ? "Last TWAP" : "TWAP"} loading={loading}>{price.format(reading?.twap)}</Metric>
            <Metric label="Confirmed" loading={loading}>{price.format(reading?.price)}</Metric>
            <Metric label={reading?.spot == null && reading?.pendingPrice != null ? "Last sample" : "Pool spot"} loading={loading}>{price.format(reading?.spot ?? reading?.pendingPrice)}</Metric>
          </div>
          <div className="feed-chart">{configuring ? <LoadingValue /> : <PriceChart pair={pair} displayExponent={reading ? price.exponent : undefined}
            nativeIdentity={identity && config ? { ...identity, network: config.network } : undefined}
            baseDecimals={deployment?.baseDecimals ?? 6} quoteDecimals={quoteDecimals} windowMs={deployment?.windowMs ?? 1_800_000} />}</div>
        </section>
        <aside className="feed-aside">
          <section className="panel feed-metrics">
            <h2>Feed details</h2>
            <div className="detail-rows">
              {quoteMetric("Pool depth", reading?.depth)}
              <Metric label="Effective window" loading={loading}>{duration}</Metric>
              <Metric label="Confirmations" loading={loading}>{reading?.observations.toString() ?? "—"}</Metric>
            </div>
            <details className="feed-method">
              <summary>Est. cost to move price <span aria-hidden="true">i</span></summary>
              <p>Assumes a constant-product pool and arbitrage restoring the price. Excludes fees.</p>
            </details>
            <div className="detail-rows">
              {quoteMetric("5% move", reading?.costToMove?.fivePercent)}
              {quoteMetric("10% move", reading?.costToMove?.tenPercent)}
            </div>
          </section>
          {(identity || configuring) && <section className="panel feed-identity">
            <h2>Feed identity</h2>
            <dl>{identifiers.map(([name, value]) =>
              value != null ? <IdentityRow key={name} name={name} value={value} />
                : configuring && <div key={name}><dt>{name}</dt><dd><LoadingValue /></dd></div>)}
            </dl>
            {loading ? <LoadingValue /> : link && <a className="inline-link" href={link} target="_blank" rel="noreferrer">Latest transaction ↗</a>}
          </section>}
        </aside>
      </div>
      {error && <p className="feed-warning" role="status">{error}</p>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Feeds />);
