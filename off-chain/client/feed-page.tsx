import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useFeedConfig, useNativeFeed } from "./native-feed";
import { nativeRequests, selectedFeed, type NativePair } from "./feed-requests";
import { explorer, relativeTime, roundedUnits, shorten, units } from "./market";
import { LoadingValue, Metric, usePriceDisplay } from "./metric";
import { PriceChart } from "./price-chart";
import { Header } from "./header";
import { MAINNET_FEEDS, pairId, POOL_WINDOW_MS, type MainnetFeed } from "../src/feed-catalog.js";
import { usePool } from "./pool-feed";
import { participation, PoolChecks, venues } from "./pool-checks";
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

type SelectPair = (id: string) => void;

function FeedPicker({ id, name, primary = "tMIN/ADA", onSelect, pending }: {
  id: string; name: string; primary?: string; onSelect: SelectPair; pending?: boolean;
}) {
  useEffect(() => { document.title = name + " · Dwelt"; }, [name]);
  return <h1 className="feed-picker">
    {name}
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m5 8 5 5 5-5" /></svg>
    <select aria-label="Select price feed" value={id} onChange={event => onSelect(event.target.value)}>
      {id === "unknown" && <option disabled value={id}>Select a feed</option>}
      <optgroup label={primary === "tMIN/ADA" ? "Dwelt oracles · Preprod" : "Dwelt oracles"}>
        <option value="">{primary}</option>
        <option value="tusdm-ada">tUSDM/ADA{pending && " · Coming soon"}</option>
      </optgroup>
      <optgroup label="Dwelt V2 · Preprod">
        <option value="tmin-ada-v2">tMIN/ADA · V2</option>
        <option value="tusdm-ada-v2">tUSDM/ADA · V2</option>
        <option value="usdcx-ada-v2">USDCx/ADA · V2</option>
      </optgroup>
      <optgroup label="Mainnet pools · Read-only">
        {MAINNET_FEEDS.map(feed => <option key={pairId(feed)} value={pairId(feed)}>{feed.baseSymbol}/ADA</option>)}
      </optgroup>
    </select>
  </h1>;
}

function MoveCost({ cost, loading, quote = "ADA", decimals = 6 }: {
  cost?: { fivePercent: bigint; tenPercent: bigint } | null; loading: boolean; quote?: string; decimals?: number;
}) {
  const amount = (value?: bigint) => value == null ? "—" : roundedUnits(value, decimals) + " " + quote;
  return <>
    <details className="feed-method">
      <summary>Est. cost to move price <span aria-hidden="true">i</span></summary>
      <p>Assumes a constant-product pool and arbitrage restoring the price. Excludes fees.</p>
    </details>
    <div className="detail-rows">
      <Metric label="5% move" loading={loading}>{amount(cost?.fivePercent)}</Metric>
      <Metric label="10% move" loading={loading}>{amount(cost?.tenPercent)}</Metric>
    </div>
  </>;
}

function PoolFeed({ feed, onSelect }: { feed: MainnetFeed; onSelect: SelectPair }) {
  const config = useFeedConfig().value;
  const { data, sample, status, now, failed, retry } = usePool(feed);
  const loading = status === "Loading";
  const pending = data?.history.status === "loading";
  const price = usePriceDisplay(sample?.spot, feed);
  const pair = feed.baseSymbol + "/ADA";
  const primary = config?.feed ? config.feed.baseSymbol + "/" + (config.feed.quoteSymbol ?? "ADA") : undefined;
  const link = sample && "https://cardanoscan.io/transaction/" + sample.poolOutRef.split("#")[0];
  const history = data?.history;
  return <>
    <div className="market-identity">
      <FeedPicker id={pairId(feed)} name={pair} primary={primary} onSelect={onSelect} />
      {loading ? <LoadingValue /> : <span role="status" className={status === "Recent" ? "feed-state live-state" : "feed-state"}>
        {status === "Recent" ? "Pool updated" : status === "Unavailable" ? "Retrying" : status}
      </span>}
      {sample && <span className="observation-age" title={new Date(sample.poolTimeMs).toUTCString()}>
        <span className="visually-hidden">Last pool output </span>{relativeTime(BigInt(sample.poolTimeMs), now)}
      </span>}
      <div className="feed-units">{price.unit}<span className="network-label">Mainnet</span></div>
    </div>
    <div className="feed-layout">
      <section className="panel history-card" aria-label="Pool prices">
        <div className="feed-prices" data-exact={price.exact} aria-busy={loading}>
          <Metric label={status === "Inactive" || status === "Update delayed" ? "Last pool spot" : "Pool spot"} loading={loading}>{price.format(sample?.spot)}</Metric>
          <Metric label="30m pool TWAP" loading={loading || pending}
            title={data?.poolTwap == null ? "Requires two reserve changes and a complete 30-minute window." : "At the last pool output"}>
            {data?.poolTwap != null ? price.format(data.poolTwap) :
              <span className="pool-note">{history?.status === "ready" ? "Low activity" : "Awaiting history"}</span>}
          </Metric>
          <Metric label="Depth (ADA)" loading={loading} title={sample ? units(sample.depth, 6, 6) + " ADA" : undefined}>
            {sample ? roundedUnits(sample.depth, 6, 0) : "—"}
          </Metric>
        </div>
        <div className="feed-chart">
          <PriceChart pair={pair} baseDecimals={feed.baseDecimals} displayExponent={price.exponent} windowMs={POOL_WINDOW_MS}
            poolHistory={{ points: history?.points ?? [], loading: loading || pending,
              failed: Boolean(failed || history?.status === "unavailable" || status === "Unavailable"), retry }} />
        </div>
      </section>
      <aside className="feed-aside">
        <section className="panel feed-metrics">
          <h2>Pool details</h2>
          <div className="detail-rows">
            <Metric label="Source">Minswap V2 · Read-only</Metric>
            <Metric label="Dwelt oracle">Coming soon</Metric>
            <Metric label="Last checked" loading={loading}>{data ? relativeTime(BigInt(data.checkedAtMs), now) : "—"}</Metric>
          </div>
          <MoveCost cost={data?.costToMove} loading={loading} />
        </section>
        <section className="panel feed-identity">
          <h2>Pool identity</h2>
          <dl>
            <IdentityRow name="Token policy" value={feed.source.base.policyId} />
            <IdentityRow name="Asset name" value={feed.source.base.tokenName} />
            <IdentityRow name="LP token" value={feed.source.authPolicy + feed.source.lpName} />
            <IdentityRow name="Pool address" value={feed.poolAddress} />
          </dl>
          {link && <a className="inline-link" href={link} target="_blank" rel="noreferrer">Latest pool transaction ↗</a>}
        </section>
      </aside>
    </div>
    {(failed || status === "Update delayed" || status === "Unavailable") &&
      <p className="feed-warning" role="status">{sample ? "Showing the last pool reading. Retrying…" : "Could not verify the latest pool output. Retrying…"}</p>}
  </>;
}

function NativeFeed({ id, onSelect }: { id: NativePair; onSelect: SelectPair }) {
  const { config, configError, pendingDeployment, reading, status, statusLabel, feedError, now } = useNativeFeed(id);
  const deployment = config?.feed;
  const identity = config?.nativeIdentity;
  const configuring = !config && !configError;
  const loading = status === "loading";
  const error = configError ?? feedError;
  const warming = status === "warming" && reading && deployment
    ? reading.observations < BigInt(deployment.warmup)
      ? `${reading.observations}/${deployment.warmup} confirmations`
      : `Building ${Math.ceil(deployment.windowMs / 60_000)}m history`
    : null;
  const quote = deployment?.quoteSymbol ?? "ADA";
  const quoteDecimals = deployment?.quoteDecimals ?? 6;
  const price = usePriceDisplay(reading?.twap ?? reading?.price, deployment);
  const pair = deployment ? `${deployment.baseSymbol}/${quote}` : nativeRequests[id].symbol + "/ADA";
  if (pendingDeployment) return <>
    <div className="market-identity">
      <FeedPicker id={id} name={pair} pending onSelect={onSelect} />
    </div>
    <section className="panel empty-panel" role="status">
      <h2>Coming soon</h2>
      <p className="field-note">{configError}</p>
      <a href="/feeds" className="inline-link">View tMIN/ADA →</a>
    </section>
  </>;
  const identifiers = [
    ["Address", identity?.address], ["Policy ID", identity?.policyId],
    ["Token name", identity?.feedName], [deployment?.aggregation?.additional.length ? venues[deployment.aggregation.primary.protocol] : "Pool", deployment?.poolAddress],
    ...(deployment?.aggregation?.additional ?? []).map(p => [venues[p.protocol], p.poolAddress] as const),
  ] as const;
  const transaction = reading?.feedOutRef.split("#")[0];
  const link = transaction ? explorer(config?.network, transaction) : null;
  const windowMs = reading?.effectiveWindowMs;
  const duration = !windowMs ? "—"
    : windowMs < 60_000n ? `${Number(windowMs) / 1000}s`
    : `${(Number(windowMs) / 60_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} min`;

  function quoteMetric(label: string, value?: bigint) {
    const title = value == null ? undefined : `${units(value, quoteDecimals, quoteDecimals)} ${quote}`;
    return <Metric label={label} title={title} loading={loading}>{value == null ? "—" : `${roundedUnits(value, quoteDecimals)} ${quote}`}</Metric>;
  }

  return <>
    <div className="market-identity">
      <FeedPicker id={id} name={id.endsWith("-v2") ? pair + " · V2" : pair} primary={id ? undefined : pair} onSelect={onSelect} />
      {loading ? <LoadingValue /> : <span role="status" className={status === "live" ? "feed-state live-state" : "feed-state"}>
        <span className="visually-hidden">Status </span>{warming ?? (status === "unavailable" ? "Awaiting verification" : statusLabel)}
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
        {deployment && reading?.sources?.length === 2 && !reading.price ? <>
          <div className="section-heading withheld-price"><h2>Oracle price</h2><strong>Unavailable</strong></div>
          <PoolChecks feed={deployment} reading={reading} />
        </> : <>
          <div className="feed-prices" data-exact={price.exact} aria-busy={loading}>
            <Metric label={reading?.twap && status !== "live" ? "Last TWAP" : "TWAP"} loading={loading}>
              {warming && !reading?.twap ? <span className="pool-note">Warming up</span> : price.format(reading?.twap)}
            </Metric>
            <Metric label={reading?.price && reading.observations === 0n ? "Initial price" : "Confirmed"} loading={loading}>{price.format(reading?.price || null)}</Metric>
            {reading?.sources?.length === 1
              ? <Metric label="Pool sample" title="Observed pool ratio before activity checks">{price.format(reading.sources[0].price)}</Metric>
              : <Metric label={deployment?.aggregation ? "Consensus" : reading?.spot == null && reading?.pendingPrice != null ? "Last sample" : "Pool spot"}
                  loading={loading}>{price.format(reading?.spot ?? (reading?.pendingPrice || null))}</Metric>}
          </div>
          <div className="feed-chart">{configuring ? <LoadingValue /> : <PriceChart pair={pair} nativePair={id} composite={!!deployment?.aggregation} displayExponent={reading ? price.exponent : undefined}
            nativeIdentity={identity && config ? { ...identity, network: config.network } : undefined}
            baseDecimals={deployment?.baseDecimals ?? 6} quoteDecimals={quoteDecimals} windowMs={deployment?.windowMs ?? 1_800_000} />}</div>
        </>}
      </section>
      <aside className="feed-aside">
        <section className="panel feed-metrics">
          <h2>Feed details</h2>
          <div className="detail-rows">
            {quoteMetric(reading?.sources && reading.sources.length > 1 ? "Included depth" : "Pool depth",
              reading?.sources?.length === 1 ? reading.sources[0].lovelace : reading?.depth)}
            <Metric label="Effective window" loading={loading}>{duration}</Metric>
            <Metric label="Confirmations" loading={loading}>{reading?.observations.toString() ?? "—"}</Metric>
          </div>
          {deployment?.aggregation ? <div className="detail-rows">
            {reading?.sources?.length === 1 && <Metric label="Reserve change">
              {reading.sources[0].changedAfter ? "After " + relativeTime(reading.sources[0].changedAfter, now) : "None observed"}
            </Metric>}
            {reading?.sources?.map((s, i) => <Metric key={i} label={venues[s.protocol]} title={s.changedAfter
              ? `Reserves changed after ${new Date(Number(s.changedAfter)).toUTCString()}` : "No qualifying change recorded"}>
              {participation[s.status]}
            </Metric>)}
          </div> : <MoveCost cost={reading?.costToMove} loading={loading} quote={quote} decimals={quoteDecimals} />}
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
  </>;
}

function Feeds() {
  const [search, setSearch] = useState(location.search);
  const feed = selectedFeed(search);
  useEffect(() => {
    const restore = () => setSearch(location.search);
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  function select(id: string) {
    const url = new URL(location.href);
    if (id) url.searchParams.set("pair", id);
    else url.searchParams.delete("pair");
    history.pushState(null, "", url);
    setSearch(url.search);
  }

  return <>
    <Header nativePair={feed?.native === "usdcx-ada-v2" ? feed.native : feed?.native?.startsWith("tusdm-") ? "tusdm-ada" : ""} />
    <main className="feed-workspace wrap" id="content" tabIndex={-1}>
      {feed?.native !== undefined ? <NativeFeed key={feed.native} id={feed.native} onSelect={select} /> :
        feed?.pool ? <PoolFeed key={pairId(feed.pool)} feed={feed.pool} onSelect={select} /> :
        <div className="market-identity">
          <FeedPicker id="unknown" name="Select a feed" onSelect={select} />
          <span role="alert">Unknown pair.</span><a className="inline-link" href="/feeds">Open default feed</a>
        </div>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Feeds />);
