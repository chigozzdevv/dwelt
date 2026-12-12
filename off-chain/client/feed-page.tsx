import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useNativeFeed } from "./native-feed";
import { explorer, relativeTime, roundedUnits, units } from "./market";
import { Metric, usePriceDisplay } from "./metric";
import { PriceChart } from "./price-chart";
import { Header } from "./header";
import "./styles.css";

function IdentityRow({ name, value }: { name: string; value: string }) {
  const [result, setResult] = useState("");
  const timer = useRef<number>(undefined);
  const code = useRef<HTMLElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setResult("Copied");
    } catch {
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
      setResult("Select to copy");
    }
    timer.current = window.setTimeout(() => setResult(""), 2000);
  }
  return <div>
    <dt>{name}</dt>
    <dd><code ref={code}>{value}</code>
      <button type="button" aria-label={`Copy ${name.toLowerCase()}`} onClick={copy}>
        <span role="status">{result}</span>
        <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="7" y="7" width="9" height="10" rx="2" /><path d="M12 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
        </svg>
      </button>
    </dd>
  </div>;
}

function Feeds() {
  useEffect(() => { document.title = "Dwelt feeds"; }, []);
  const { config, configError, reading, status, statusLabel, feedError, now } = useNativeFeed();
  const deployment = config?.feed;
  const identity = config?.nativeIdentity;
  const error = configError ?? feedError;
  const warming = reading?.status === "warming" && deployment
    ? reading.observations < BigInt(deployment.warmup)
      ? `Warm-up ${reading.observations}/${deployment.warmup}`
      : `Building ${Math.ceil(deployment.windowMs / 60_000)}m history`
    : null;
  const quote = deployment?.quoteSymbol ?? "ADA";
  const quoteDecimals = deployment?.quoteDecimals ?? 6;
  const price = usePriceDisplay(reading?.twap ?? reading?.price, deployment);
  const pair = deployment ? `${deployment.baseSymbol}/${quote}` : "Dwelt feeds";
  const transaction = reading?.feedOutRef.split("#")[0];
  const link = transaction ? explorer(config?.network, transaction) : null;
  const windowMs = reading?.effectiveWindowMs;
  const duration = !windowMs ? (status === "warming" ? "Warming up" : "—")
    : windowMs < 60_000n ? `${Number(windowMs) / 1000}s`
    : `${(Number(windowMs) / 60_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} min`;

  function quoteMetric(label: string, value?: bigint) {
    const title = value == null ? undefined : `${units(value, quoteDecimals, quoteDecimals)} ${quote}`;
    return <Metric label={label} title={title}>{value == null ? "—" : `${roundedUnits(value, quoteDecimals)} ${quote}`}</Metric>;
  }

  return <>
    <Header />
    {error && <p className="system-message" role="status">{error}</p>}
    <main className="feed-workspace wrap" id="content" tabIndex={-1}>
      <div className="market-header">
        <div className="market-identity">
          <h1>{pair}</h1>
          <span role="status" className={status === "live" ? "feed-state live-state" : "feed-state"}>
            <span className="visually-hidden">Status </span>{status === "warming" ? warming ?? statusLabel : statusLabel}
          </span>
          {deployment && price.unit}
          <span className="network-label">{config?.network === "devnet" ? "Local devnet" : config?.network}</span>
        </div>
        <div className="metrics" data-exact={price.exact} aria-busy={status === "loading"}>
          <Metric label={reading?.twap && status !== "live" ? "Last verified TWAP" : "TWAP"}>{price.format(reading?.twap)}</Metric>
          <Metric label="Confirmed price">{price.format(reading?.price)}</Metric>
          <Metric label={reading?.spot == null && reading?.pendingPrice != null ? "Last sampled pool price" : "Pool spot"}>{price.format(reading?.spot ?? reading?.pendingPrice)}</Metric>
          <Metric label="Last observation">{reading ? relativeTime(reading.lastObservationMs, now) : "—"}</Metric>
        </div>
      </div>
      <section className="panel history-card">
        <h2>Price history</h2>
        <div className="feed-chart"><PriceChart pair={pair}
          nativeIdentity={identity && config ? { ...identity, network: config.network } : undefined}
          baseDecimals={deployment?.baseDecimals ?? 6} quoteDecimals={quoteDecimals} windowMs={deployment?.windowMs ?? 1_800_000} /></div>
      </section>
      <section className="metrics feed-metrics" aria-label="Feed verification">
        {quoteMetric("Quote reserve depth", reading?.depth)}
        {quoteMetric("Cost to move 5%", reading?.costToMove?.fivePercent)}
        {quoteMetric("Cost to move 10%", reading?.costToMove?.tenPercent)}
        <Metric label="Effective window">{duration}</Metric>
        <Metric label="Confirmations">{reading?.observations.toString() ?? "—"}</Metric>
      </section>
      <p className="feed-note">Cost estimates assume a constant-product pool and arbitrage restoring the price after a push. Fees are additional.</p>
      {identity && <section className="panel feed-identity">
        <div className="panel-heading"><h2>Feed identity</h2>{link && <a href={link} target="_blank" rel="noreferrer">Latest transaction ↗</a>}</div>
        <dl>
          <IdentityRow name="Address" value={identity.address} />
          <IdentityRow name="Policy" value={identity.policyId} />
          <IdentityRow name="Token name" value={identity.feedName} />
          {deployment && <IdentityRow name="Pool" value={deployment.poolAddress} />}
        </dl>
      </section>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Feeds />);
