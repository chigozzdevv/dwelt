import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { NativeFeedDeployment, PoolPriceReading } from "../src/index.js";
import { explorer, markText, relativeTime, units } from "./market";
import { Metric } from "./metric";
import { PriceChart } from "./price-chart";
import "./styles.css";

type Snapshot = {
  network: "devnet" | "preprod" | "preview";
  deployment: NativeFeedDeployment;
  identity: { address: string; policyId: string; tokenName: string };
  reading: PoolPriceReading;
};

const integerFields = new Set([
  "price", "twap", "confirmed", "depth", "asOfMs", "lastObservationMs", "lastObservationUpperMs",
  "nextObservationMs", "observations", "confirmations", "windowMs", "effectiveWindowMs",
  "pendingPrice", "spot", "time", "cumulative", "fivePercent", "tenPercent",
]);

function Feeds() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    document.title = "Dwelt feeds";
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const response = await fetch("/api/feeds", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]), cache: "no-store",
        });
        const result = JSON.parse(await response.text(), (key, value) =>
          integerFields.has(key) && typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value);
        if (!response.ok) throw new Error(result.message ?? "The feed is unavailable.");
        if (!controller.signal.aborted) { setSnapshot(result); setError(undefined); }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "The feed is unavailable.");
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 15_000);
    }
    void refresh();
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); window.clearTimeout(timer); window.clearInterval(clock); };
  }, []);

  const deployment = snapshot?.deployment;
  const reading = snapshot?.reading;
  const expired = reading && deployment && BigInt(now) - reading.lastObservationMs > BigInt(deployment.maxStalenessMs);
  const warming = reading?.status === "warming" && deployment
    ? reading.observations < BigInt(deployment.warmup)
      ? `Warm-up ${reading.observations}/${deployment.warmup}`
      : `Building ${Math.ceil(deployment.windowMs / 60_000)}m history`
    : null;
  const status = error ? "Unavailable" : expired ? "Stale" : warming ?? reading?.status ?? "Loading";
  const quote = deployment?.quoteSymbol ?? "ADA";
  const quoteDecimals = deployment?.quoteDecimals ?? 6;
  const pair = deployment ? `${deployment.baseSymbol}/${quote}` : "Dwelt feeds";
  const transaction = reading?.feedOutRef.split("#")[0];
  const link = transaction ? explorer(snapshot?.network, transaction) : null;

  return <>
    <header className="app-header">
      <a className="brand" href="/"><span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong></a>
      <nav aria-label="Primary"><a href="/feeds" aria-current="page">Feeds</a><a href="/demo">Demo</a></nav>
      <div className="header-actions">{snapshot?.network}</div>
    </header>
    {error && <p className="system-message" role="status">{error}</p>}
    <main className="feed-workspace">
      <div className="market-header">
        <div className="market-identity"><h1>{pair}</h1></div>
        <div className="metrics">
          <Metric label="TWAP">{!error && !expired && reading?.status === "live" ? markText(reading.twap, deployment?.baseDecimals ?? 6, quoteDecimals) : "—"}</Metric>
          <Metric label="Confirmed price">{markText(reading?.price, deployment?.baseDecimals ?? 6, quoteDecimals)}</Metric>
          <Metric label="Pool spot">{markText(reading?.spot, deployment?.baseDecimals ?? 6, quoteDecimals)}</Metric>
          <Metric label="Status">{status}</Metric>
          <Metric label="Last observation">{reading ? relativeTime(reading.lastObservationMs, now) : "—"}</Metric>
        </div>
      </div>
      <div className="feed-chart"><PriceChart native reading={reading ?? null} pair={pair}
        nativeIdentity={snapshot && { policyId: snapshot.identity.policyId, feedName: snapshot.identity.tokenName }}
        baseDecimals={deployment?.baseDecimals ?? 6} quoteDecimals={quoteDecimals} windowMs={deployment?.windowMs ?? 1_800_000} /></div>
      <section className="metrics feed-metrics" aria-label="Feed verification">
        <Metric label="Quote reserve depth">{reading ? `${units(reading.depth, quoteDecimals)} ${quote}` : "—"}</Metric>
        <Metric label="Cost to move 5%">{reading?.costToMove ? `${units(reading.costToMove.fivePercent, quoteDecimals)} ${quote}` : "—"}</Metric>
        <Metric label="Cost to move 10%">{reading?.costToMove ? `${units(reading.costToMove.tenPercent, quoteDecimals)} ${quote}` : "—"}</Metric>
        <Metric label="Effective window">{reading?.effectiveWindowMs ? reading.effectiveWindowMs < 60_000n ? `${Number(reading.effectiveWindowMs) / 1000}s` : `${(Number(reading.effectiveWindowMs) / 60_000).toFixed(1)} min` : "Warming up"}</Metric>
        <Metric label="Confirmations">{reading?.observations.toString() ?? "—"}</Metric>
      </section>
      <p className="feed-note">Cost estimates assume a constant-product pool and arbitrage restoring the price after a push. Fees are additional.</p>
      {snapshot && <section className="panel feed-identity">
        <div className="panel-heading"><h2>Feed identity</h2>{link && <a href={link} target="_blank" rel="noreferrer">Latest transaction ↗</a>}</div>
        <dl>
          <div><dt>Address</dt><dd>{snapshot.identity.address}</dd></div>
          <div><dt>Policy</dt><dd>{snapshot.identity.policyId}</dd></div>
          <div><dt>Token name</dt><dd>{snapshot.identity.tokenName}</dd></div>
          <div><dt>Pool</dt><dd>{deployment?.poolAddress}</dd></div>
        </dl>
      </section>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Feeds />);
