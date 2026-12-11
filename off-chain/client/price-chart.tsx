import {
  ColorType, CrosshairMode, LineSeries, LineType, createChart,
  type AutoscaleInfo, type IChartApi, type ISeriesApi, type LineData, type Time, type UTCTimestamp, type WhitespaceData,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { archivePrice, nativeGrid, nativeLines, priceExponent, relativeBps, useNativeHistory, type NativeIdentity } from "./chart-data";
import { displayPrice } from "../src/price-scale.js";

const colors = { pool: "#ffb08b", confirmed: "#88adf5", twap: "#74e0bb" };
const channels = ["pool", "confirmed", "twap"] as const;
const ranges = [{ label: "1h", ms: 3_600_000 }, { label: "3h", ms: 10_800_000 }, { label: "All", ms: Infinity }];
type Track = { kind: keyof typeof colors; points: readonly LineData<UTCTimestamp>[] };
type ChartSeries = { kind: Track["kind"]; line: ISeriesApi<"Line"> };
const priceAxis = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 9 });
const dateTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });
const shortBasis = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
const fineBasis = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 });
const clock = (at: number) => `${dateTime.format(at)} UTC`;
const axisClock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });
const basis = (value: number) => {
  if (Math.abs(value) < 5e-9) return "0 bp";
  const formatter = Math.abs(value) < 0.001 ? fineBasis : shortBasis;
  return `${value > 0 ? "+" : ""}${formatter.format(value)} bp`;
};

export function PriceChart({ pair, baseDecimals, quoteDecimals = 6, windowMs, nativeIdentity }: {
  pair: string; baseDecimals: number; quoteDecimals?: number; windowMs: number; nativeIdentity?: NativeIdentity;
}) {
  const { snapshot: history, requesting, retry } = useNativeHistory(nativeIdentity);
  const [rangeMs, setRangeMs] = useState(Infinity);
  const [relative, setRelative] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState<readonly Track["kind"][]>(channels);
  const [hovered, setHovered] = useState<UTCTimestamp>();
  const panel = useRef<HTMLElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ChartSeries[]>([]);
  const navigated = useRef(false);
  const identity = nativeIdentity ? `${nativeIdentity.network}/${nativeIdentity.policyId}${nativeIdentity.feedName}` : "";
  const points = history?.points;
  const visible = useMemo(() => {
    if (!points?.length) return [];
    const start = points[points.length - 1].confirmedAtMs - rangeMs;
    return points.filter(point => point.confirmedAtMs >= start);
  }, [points, rangeMs]);
  const reference = relative ? visible[0]?.samplePrice : undefined;
  const exponent = relative || !visible.length ? 0 : priceExponent(displayPrice(visible[0].samplePrice, baseDecimals, quoteDecimals));
  const lines = useMemo(() => nativeLines(visible, history?.maxStalenessMs ?? 0, baseDecimals, Date.now(), quoteDecimals, reference, exponent),
    [visible, history?.maxStalenessMs, baseDecimals, quoteDecimals, reference, exponent]);
  const tracks = useMemo<Track[]>(() => [
    { kind: "pool", points: lines.samples },
    ...lines.confirmed.map(track => ({ kind: "confirmed" as const, points: track })),
    ...lines.twaps.map(track => ({ kind: "twap" as const, points: track })),
  ], [lines]);
  const available = useMemo(() => new Set(tracks.filter(track => track.points.length).map(track => track.kind)), [tracks]);
  const shown = enabled.some(kind => available.has(kind)) ? enabled : channels;
  const canHide = shown.filter(kind => available.has(kind)).length > 1;
  function toggle(kind: Track["kind"]) {
    if (shown.includes(kind)) {
      if (canHide) setEnabled(shown.filter(key => key !== kind));
    } else setEnabled([...shown, kind]);
  }
  const latest = visible.at(-1);
  const hoveredPoint = hovered === undefined ? undefined : visible.find(point => Math.floor(point.confirmedAtMs / 1000) === hovered);
  const selected = hoveredPoint ?? latest;

  useEffect(() => {
    navigated.current = false;
    setHovered(undefined);
    chart.current?.priceScale("right").setAutoScale(true);
  }, [identity, rangeMs, relative]);

  useEffect(() => {
    if (!element.current) return;
    const style = getComputedStyle(element.current);
    const api = createChart(element.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#a4afb2", fontFamily: style.fontFamily, fontSize: 11 },
      grid: { horzLines: { color: "#242c2f" }, vertLines: { color: "#1b2427" } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { color: "#728184", labelBackgroundColor: "#344347" },
        vertLine: { color: "#728184", labelBackgroundColor: "#344347" } },
      rightPriceScale: { borderVisible: false, minimumWidth: 66, scaleMargins: { top: 0.10, bottom: 0.13 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#242c2f", rightOffset: 2, ignoreWhitespaceIndices: true, fixLeftEdge: true,
        barSpacing: 16, minBarSpacing: 0.02, maxBarSpacing: 44 },
      localization: { priceFormatter: relative ? basis : priceAxis.format,
        timeFormatter: (time: Time) => typeof time === "number" ? axisClock.format(time * 1_000) + " UTC" : String(time) },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
    });
    api.subscribeCrosshairMove(event => setHovered(typeof event.time === "number" ? event.time : undefined));
    api.timeScale().subscribeSizeChange(() => { if (!navigated.current) api.timeScale().fitContent(); });
    chart.current = api;
    return () => { api.remove(); chart.current = null; series.current = []; };
  }, [identity, relative]);

  useEffect(() => {
    const api = chart.current;
    if (!api) return;
    const visibleRange = navigated.current ? api.timeScale().getVisibleRange() : null;
    const allValues = tracks.flatMap(track => track.points.map(point => point.value));
    const magnitude = Math.max(...allValues.map(Math.abs), 1e-20);
    const precision = relative ? Math.min(8, Math.max(3, 5 - Math.floor(Math.log10(magnitude))))
      : Math.min(20, Math.max(0, 8 - Math.floor(Math.log10(magnitude))));
    const minMove = 10 ** -precision;
    const grid = nativeGrid(tracks.flatMap(track => track.points.map(point => point.time)));
    while (series.current.length > tracks.length) api.removeSeries(series.current.pop()!.line);
    for (const [index, track] of tracks.entries()) {
      const options = {
        color: colors[track.kind], lineWidth: track.kind === "twap" ? 2 : 1, visible: shown.includes(track.kind),
        lineType: track.kind === "confirmed" ? LineType.WithSteps : LineType.Simple,
        lineVisible: track.kind !== "pool", pointMarkersVisible: track.kind !== "confirmed" || track.points.length === 1,
        pointMarkersRadius: track.points.length > 180 ? 1.5 : track.kind === "pool" ? 2.7 : 2,
        priceFormat: { type: "price", precision, minMove },
        autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
          const info = original();
          if (!info?.priceRange) return info;
          const { minValue, maxValue } = info.priceRange;
          return maxValue - minValue >= minMove * 4 ? info : {
            ...info, priceRange: { minValue: minValue - minMove * 2, maxValue: maxValue + minMove * 2 },
          };
        },
        crosshairMarkerVisible: true, lastValueVisible: false, priceLineVisible: false,
      } as const;
      const previous = series.current[index];
      let line: ISeriesApi<"Line">;
      if (previous?.kind === track.kind) {
        line = previous.line;
        line.applyOptions(options);
      } else {
        if (previous) api.removeSeries(previous.line);
        line = api.addSeries(LineSeries, options);
        series.current[index] = { kind: track.kind, line };
      }
      if (index === 0) {
        const samples = new Map(track.points.map(point => [point.time, point]));
        line.setData(grid.map<LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>>(time => samples.get(time) ?? { time }));
      } else line.setData([...track.points]);
    }
    if (!navigated.current) api.timeScale().fitContent();
    else if (visibleRange) api.timeScale().setVisibleRange(visibleRange);
  }, [tracks, relative, identity, shown]);

  useEffect(() => {
    if (!expanded) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const trigger = expandButton.current;
    trigger?.focus({ preventScroll: true });
    function exit(event: KeyboardEvent) {
      if (event.key === "Escape") setExpanded(false);
      if (event.key !== "Tab") return;
      const controls = panel.current?.querySelectorAll<HTMLElement>("button:enabled, a[href]");
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
    window.addEventListener("keydown", exit);
    return () => {
      window.removeEventListener("keydown", exit);
      document.body.style.overflow = overflow;
      trigger?.focus({ preventScroll: true });
    };
  }, [expanded]);

  const loading = Boolean(nativeIdentity && (!history || history.status === "loading"));
  const failed = history?.status === "unavailable" || history?.status === "stale";
  const values = selected && { pool: selected.samplePrice, confirmed: selected.price, twap: selected.twapAtConfirmation };
  const sampled = visible.map(point => point.samplePrice);
  const low = sampled.reduce((value, sample) => sample < value ? sample : value, sampled[0] ?? 1n);
  const high = sampled.reduce((value, sample) => sample > value ? sample : value, sampled[0] ?? 1n);
  const gaps = visible.filter((point, index) => index > 0 && (point.continuityReset || point.freshnessGapBefore)).length;
  const rangeBps = relativeBps(high, low);
  const twapLabel = windowMs < 60_000 ? `${Math.round(windowMs / 1_000)}s TWAP` : `${Math.round(windowMs / 60_000)}m TWAP`;
  const names = { pool: "Pool sample", confirmed: "Confirmed", twap: twapLabel };
  const format = (value: bigint) => reference ? basis(relativeBps(value, reference)) : archivePrice(value, baseDecimals, quoteDecimals);
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label={`${pair} native feed history`}
    ref={panel} role={expanded ? "dialog" : undefined} aria-modal={expanded || undefined}>
    <div className="chart-toolbar">
      <div className="chart-options">
        <div className="chart-intervals" role="group" aria-label="History range">{ranges.map(range =>
          <button key={range.label} type="button" className={rangeMs === range.ms ? "selected" : ""}
            aria-pressed={rangeMs === range.ms} onClick={() => setRangeMs(range.ms)}>{range.label}</button>)}</div>
        <div className="chart-intervals" role="group" aria-label="Price scale">
          <button type="button" className={!relative ? "selected" : ""} aria-pressed={!relative} onClick={() => setRelative(false)}>Price</button>
          <button type="button" title="Change from the first pool sample in this range" className={relative ? "selected" : ""}
            aria-pressed={relative} onClick={() => setRelative(true)}>Δ bps</button>
        </div>
      </div>
      <div className="chart-actions">
        {failed && <button type="button" onClick={retry} disabled={requesting}
          title={history?.retryAtMs ? `Automatic retry after ${clock(history.retryAtMs)}` : undefined}>
          {requesting ? "Checking…" : "Retry history"}</button>}
        <button type="button" title="Reset chart view" aria-label="Reset chart view" onClick={() => {
          navigated.current = false;
          setHovered(undefined);
          setEnabled(channels);
          chart.current?.priceScale("right").setAutoScale(true);
          chart.current?.timeScale().fitContent();
        }}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 10a9 9 0 1 1 2 8M3 4v6h6" /></svg></button>
        <button type="button" ref={expandButton} title={expanded ? "Exit full screen" : "Full screen"} aria-label={expanded ? "Exit full screen" : "Full screen"}
          aria-pressed={expanded} onClick={() => setExpanded(!expanded)}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5" /></svg></button>
      </div>
    </div>
    <div className="chart-frame native-frame">
      <div className="chart-legend native-legend">
        <div className="chart-caption">
          <strong>{pair}</strong>
          <span>{relative ? "Change from first sample in range" : "Confirmed feed history"}</span>
          {selected && <span className="chart-time" title={`Pool sampled ${clock(selected.observedAtMs)}`}>
            {hoveredPoint ? "Confirmed " : "Latest archived "}{clock(selected.confirmedAtMs)}
          </span>}
          {exponent !== 0 && <span className="chart-unit">Axis ×10<sup>{exponent}</sup> {pair.split("/").at(-1)}</span>}
        </div>
        {visible.length > 0 && <div className="chart-ohlc" role="group" aria-label="Visible price series">
          {channels.map(kind => {
            const value = values?.[kind];
            const active = shown.includes(kind) && available.has(kind);
            return <button key={kind} type="button" aria-pressed={active} disabled={!available.has(kind)}
              aria-disabled={active && !canHide} onClick={() => toggle(kind)}
              title={active && !canHide ? "Keep one series visible" : `${active ? "Hide" : "Show"} ${names[kind]}`}>
              <span className="series-label"><i aria-hidden="true" style={{ background: colors[kind] }} />{names[kind]}</span>
              <b title={reference && value != null ? `${priceAxis.format(relativeBps(value, reference))} bp` : undefined}>
                {value != null ? format(value) : "—"}
              </b>
            </button>;
          })}
        </div>}
        <div className="chart-meta">
          {failed ? <span className="chart-status" role="status">{visible.length ? "Showing the saved archive. Updates delayed." : "History could not sync."}
            {history?.fetchedAtMs ? ` Last synced ${clock(history.fetchedAtMs)}.` : ""}</span>
            : loading && visible.length ? <span>Syncing history · {visible.length} observations loaded</span>
            : visible.length ? <span title="Archived after 12 blocks. Pool samples are discrete observations, and TWAP points are evaluated at confirmation.">
              {visible.length} {visible.length === 1 ? "observation" : "observations"} · {high === low ? "Pool sample unchanged" :
                `${rangeBps < 0.001 ? "<0.001" : shortBasis.format(rangeBps)} bp pool sample range`}
              {gaps ? ` · ${gaps} ${gaps === 1 ? "gap" : "gaps"}` : ""}
            </span> : null}
          {hoveredPoint?.freshnessGapBefore && <span title={
            `${clock(hoveredPoint.freshnessGapBefore.fromMs)} to ${clock(hoveredPoint.freshnessGapBefore.toMs)}`
          }>Feed resumed after a freshness gap</span>}
          {hoveredPoint?.continuityReset && !hoveredPoint.freshnessGapBefore && <span>TWAP warm-up restarted</span>}
        </div>
      </div>
      {!visible.length && <div className="chart-empty" role="status">{loading ? "Loading confirmed Dwelt observations…" :
        !nativeIdentity ? "Waiting for the feed identity" : failed ? "Confirmed history is temporarily unavailable" :
          "Waiting for the first observation to confirm"}</div>}
      <div className="chart-canvas" ref={element} onPointerMoveCapture={event => { if (event.buttons) navigated.current = true; }}
        onWheelCapture={() => { navigated.current = true; }} />
    </div>
  </section>;
}
