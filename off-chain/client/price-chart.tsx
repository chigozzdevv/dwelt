import {
  AreaSeries, ColorType, CrosshairMode, LineSeries, LineStyle, LineType, createChart,
  type AutoscaleInfo, type IChartApi, type ISeriesApi, type LineData, type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { exactPrice, priceExponent, priceUnit } from "./market";
import { LoadingValue } from "./metric";
import {
  nativeGrid, nativeLines, relativeBps, seriesUpdate, useNativeHistory,
  type ChartPoint, type NativeIdentity, type NativeObservation,
} from "./chart-data";
import "./price-chart.css";

const colors = { twap: "#76e7be", confirmed: "#a2b7ee", pool: "#ffb68d" };
const channels = ["twap", "confirmed", "pool"] as const;
const ranges = [{ label: "1h", ms: 3_600_000 }, { label: "3h", ms: 10_800_000 }, { label: "All", ms: Infinity }];
type Channel = keyof typeof colors;
type Track = { kind: Channel; points: readonly LineData<UTCTimestamp>[] };
type ChartSeries = ISeriesApi<"Area"> | ISeriesApi<"Line">;
type Plot = { series: ChartSeries; style: string; precision: number; shift: number; data: readonly ChartPoint[] };
type Inspection = { time: UTCTimestamp; left: boolean; above: boolean };
const clock = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const exactTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });
const basis = new Intl.NumberFormat("en-US", { maximumFractionDigits: 5, signDisplay: "exceptZero" });
const stamp = (point: NativeObservation) => Math.floor(point.confirmedAtMs / 1_000) as UTCTimestamp;

function axisFor(tracks: readonly Track[], relative: boolean, shift: number) {
  const prices = tracks.flatMap(track => track.points.map(point => point.value));
  const span = Math.max(...prices) - Math.min(...prices);
  const precision = span > 0 ? Math.max(0, Math.min(9, 2 - Math.floor(Math.log10(span)))) : relative ? 3 : 6;
  const minMove = 10 ** -precision;
  const format = new Intl.NumberFormat("en-US", { maximumFractionDigits: Math.min(20, Math.max(0, precision - shift)) });
  return { precision, minMove, format: (value: number) => format.format(value * 10 ** shift) };
}

function drawSeries(api: IChartApi, tracks: readonly Track[], relative: boolean, previous: readonly Plot[], shift: number) {
  const { precision, minMove, format } = axisFor(tracks, relative, shift);
  if (previous[0]?.precision !== precision || previous[0]?.shift !== shift) api.applyOptions({ localization: { priceFormatter: format } });
  const times = tracks.flatMap(track => track.points.map(point => point.time));
  const grid = nativeGrid(times);
  const common = {
    priceFormat: { type: "price", precision, minMove },
    priceLineVisible: false, lastValueVisible: false, crosshairMarkerRadius: 4,
    crosshairMarkerBorderColor: "#101617", crosshairMarkerBorderWidth: 2,
    autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
      const info = original();
      if (!info?.priceRange) return info;
      const { minValue, maxValue } = info.priceRange;
      if (maxValue - minValue >= minMove * 6) return info;
      return { ...info, priceRange: { minValue: minValue - minMove * 3, maxValue: maxValue + minMove * 3 } };
    },
  } as const;
  const plotted: Plot[] = [];
  let reuse = true;
  function plot(style: string, data: readonly ChartPoint[], create: () => ChartSeries) {
    const old = previous[plotted.length];
    // Reuse the matching prefix so new series keep their intended layer order.
    reuse &&= old?.style === style;
    const series = reuse ? old.series : create();
    if (reuse && old.precision !== precision) series.applyOptions(common);
    const change = reuse ? seriesUpdate(old.data, data) : "replace";
    if (change === "append") series.update(data.at(-1)!);
    if (change === "replace") series.setData([...data]);
    plotted.push({ series, style, precision, shift, data });
  }
  for (const { kind, points } of tracks) {
    const isolated = points.length === 1;
    const radius = isolated ? 3 : kind === "pool" && points.length > 180 ? 1.5 : 2.5;
    let data: readonly ChartPoint[] = points;
    if (plotted.length === 0) {
      const samples = new Map(points.map(point => [point.time, point]));
      data = grid.map(time => samples.get(time) ?? { time });
    }
    plot(`${kind}/${radius}`, data, () => kind === "twap" && !isolated
      ? api.addSeries(AreaSeries, {
        ...common, lineColor: colors.twap, lineWidth: 2, topColor: "rgba(118, 231, 190, .26)",
        bottomColor: "rgba(118, 231, 190, .008)", relativeGradient: false,
      })
      : api.addSeries(LineSeries, {
        ...common, color: colors[kind], lineWidth: 2, lineType: LineType.WithSteps,
        lineVisible: kind !== "pool" && !isolated, pointMarkersVisible: kind === "pool" || isolated,
        pointMarkersRadius: radius,
      }));
  }
  const lastAverage = tracks.findLast(track => track.kind === "twap");
  if (lastAverage && lastAverage.points.length > 1) {
    plot("endpoint", [lastAverage.points.at(-1)!], () => api.addSeries(LineSeries, {
      ...common, color: colors.twap, lineVisible: false, pointMarkersVisible: true,
      pointMarkersRadius: 3.5, crosshairMarkerVisible: false,
    }));
  }
  for (const [index, old] of previous.entries()) {
    if (old.series !== plotted[index]?.series) api.removeSeries(old.series);
  }
  return plotted;
}

export function PriceChart({ pair, baseDecimals, quoteDecimals = 6, windowMs, nativeIdentity, displayExponent }: {
  pair: string; baseDecimals: number; quoteDecimals?: number; windowMs: number; nativeIdentity?: NativeIdentity;
  displayExponent?: number;
}) {
  const { snapshot: history, requesting, retry } = useNativeHistory(nativeIdentity);
  const [rangeMs, setRangeMs] = useState(Infinity);
  const [relative, setRelative] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState<readonly Channel[]>();
  const [hovered, setHovered] = useState<Inspection>();
  const panel = useRef<HTMLElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const plotted = useRef<Plot[]>([]);
  const navigated = useRef(false);
  const identity = nativeIdentity ? `${nativeIdentity.network}/${nativeIdentity.policyId}${nativeIdentity.feedName}` : "";
  const points = history?.points;
  const visible = useMemo(() => {
    if (!points?.length) return [];
    const start = points[points.length - 1].confirmedAtMs - rangeMs;
    return points.filter(point => point.confirmedAtMs >= start);
  }, [points, rangeMs]);
  const reference = relative ? visible[0]?.samplePrice : undefined;
  const last = visible.at(-1);
  const exponent = relative ? 0 : priceExponent(last?.twapAtConfirmation ?? last?.price, baseDecimals, quoteDecimals);
  const unitExponent = displayExponent ?? exponent;
  const shift = relative ? 0 : exponent - unitExponent;
  const lines = useMemo(() => nativeLines(visible, history?.maxStalenessMs ?? 0, baseDecimals, Date.now(), quoteDecimals, reference, exponent),
    [visible, history?.maxStalenessMs, baseDecimals, quoteDecimals, reference, exponent]);
  const tracks = useMemo<Track[]>(() => [
    ...lines.twaps.map(track => ({ kind: "twap" as const, points: track })),
    ...lines.confirmed.map(track => ({ kind: "confirmed" as const, points: track })),
    ...(lines.samples.length ? [{ kind: "pool" as const, points: lines.samples }] : []),
  ], [lines]);
  const available = useMemo(() => new Set(tracks.map(track => track.kind)), [tracks]);
  const shown = useMemo(() => {
    const selected = enabled?.filter(kind => available.has(kind));
    if (selected?.length) return selected;
    if (available.has("twap")) return ["twap"] as const;
    return channels.filter(kind => available.has(kind)).slice(0, 1);
  }, [available, enabled]);
  const active = useMemo(() => tracks.filter(track => shown.some(kind => kind === track.kind)), [tracks, shown]);
  const observations = useMemo(() => {
    const times = new Set(active.flatMap(track => track.points.map(point => point.time)));
    return visible.filter(point => times.has(stamp(point)));
  }, [active, visible]);
  const latest = observations.at(-1);
  const selected = hovered && observations.find(point => stamp(point) === hovered.time);
  const values = selected && { pool: selected.samplePrice, confirmed: selected.price, twap: selected.twapAtConfirmation };
  const twapLabel = windowMs < 60_000 ? `${Math.round(windowMs / 1_000)}s TWAP` : `${Math.round(windowMs / 60_000)}m TWAP`;
  const names = { pool: "Pool sample", confirmed: "Confirmed", twap: twapLabel };
  const loading = Boolean(nativeIdentity && (!history || history.status === "loading"));
  const failed = history?.status === "unavailable" || history?.status === "stale";
  const gaps = visible.filter((point, index) => index > 0 && (point.continuityReset || point.freshnessGapBefore)).length;
  const [base, quote] = pair.split("/");

  function reset() {
    navigated.current = false;
    setHovered(undefined);
    setEnabled(undefined);
    chart.current?.priceScale("right").setAutoScale(true);
    chart.current?.timeScale().fitContent();
  }

  useEffect(() => {
    navigated.current = false;
    setHovered(undefined);
  }, [identity, rangeMs, relative, enabled]);

  useEffect(() => {
    const root = element.current;
    if (!root) return;
    const api = createChart(root, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#9dacab", fontFamily: getComputedStyle(root).fontFamily, fontSize: 12 },
      grid: { horzLines: { color: "#263031", style: LineStyle.Dashed }, vertLines: { visible: false } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { visible: false, labelVisible: false },
        vertLine: { color: "#607874", labelVisible: false, style: LineStyle.Dashed } },
      rightPriceScale: { borderVisible: false, entireTextOnly: true, minimumWidth: 64, scaleMargins: { top: 0.14, bottom: 0.13 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderVisible: false, rightOffsetPixels: 14,
        ignoreWhitespaceIndices: true, barSpacing: 16, minBarSpacing: 0.02, fixLeftEdge: true },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
      handleScale: { mouseWheel: false, pinch: true },
    });
    api.subscribeCrosshairMove(({ time, point }) => {
      if (typeof time !== "number" || !point) return setHovered(undefined);
      const left = point.x > root.clientWidth / 2;
      const above = point.y > root.clientHeight / 2;
      setHovered(last => last?.time === time && last.left === left && last.above === above ? last : { time, left, above });
    });
    api.timeScale().subscribeSizeChange(() => { if (!navigated.current) api.timeScale().fitContent(); });
    chart.current = api;
    return () => { api.remove(); chart.current = null; plotted.current = []; };
  }, [identity]);

  useEffect(() => {
    const api = chart.current;
    if (!api) return;
    const scale = api.timeScale();
    const anchor = navigated.current ? scale.getVisibleRange()?.to : undefined;
    const range = scale.getVisibleLogicalRange();
    const before = anchor === undefined ? null : scale.timeToIndex(anchor);
    plotted.current = drawSeries(api, active, relative, plotted.current, shift);
    const after = anchor === undefined ? null : scale.timeToIndex(anchor, true);
    if (range && before !== null && after !== null) {
      const shift = after - before;
      scale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
    } else {
      navigated.current = false;
      api.priceScale("right").setAutoScale(true);
      scale.fitContent();
    }
  }, [active, relative, identity, shift]);

  useEffect(() => {
    if (!expanded) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const trigger = expandButton.current;
    trigger?.focus({ preventScroll: true });
    function exit(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") setExpanded(false);
      if (event.key !== "Tab") return;
      const controls = panel.current?.querySelectorAll<HTMLElement>('button:enabled, [tabindex="0"], a[href]');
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

  function inspect(event: KeyboardEvent<HTMLDivElement>) {
    if (!latest || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = selected ? observations.indexOf(selected) : observations.length - 1;
    const next = event.key === "Home" ? observations[0] : event.key === "End" ? latest
      : observations[index + (event.key === "ArrowLeft" ? -1 : 1)];
    if (next) setHovered({ time: stamp(next), left: false, above: true });
  }

  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label={`${pair} native feed history`}
    ref={panel} role={expanded ? "dialog" : undefined} aria-modal={expanded || undefined}>
    <div className="chart-toolbar">
      {expanded && <strong>{pair}</strong>}
      <div className="chart-series" role="group" aria-label="Visible price series">
        {channels.map(kind => {
          const active = shown.some(current => current === kind);
          const required = active && shown.length === 1;
          return <button key={kind} type="button" aria-pressed={active} disabled={!available.has(kind)}
            aria-disabled={required} onClick={() => {
              if (!required) setEnabled(active ? shown.filter(item => item !== kind) : [...shown, kind]);
            }} title={required ? "Keep one series visible" : `${active ? "Hide" : "Show"} ${names[kind]}`}>
            <i aria-hidden="true" style={{ color: colors[kind] }} />{names[kind]}
          </button>;
        })}
      </div>
      <div className="chart-options">
        <div className="chart-ranges" role="group" aria-label="History range">{ranges.map(range =>
          <button key={range.label} type="button" aria-pressed={rangeMs === range.ms} onClick={() => setRangeMs(range.ms)}>
            {range.label}</button>)}</div>
        <div className="chart-scales" role="group" aria-label="Price scale">
          <button type="button" aria-pressed={!relative} onClick={() => setRelative(false)}>Price</button>
          <button type="button" title="Change from the first pool sample in this range" aria-pressed={relative}
            onClick={() => setRelative(true)}>Δ bps</button>
        </div>
        <div className="chart-actions">
          <button type="button" title="Reset chart view" aria-label="Reset chart view" onClick={reset}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10a9 9 0 1 1 2 8M3 4v6h6" /></svg>
          </button>
          <button type="button" ref={expandButton} title={expanded ? "Exit full screen" : "Full screen"}
            aria-label={expanded ? "Exit full screen" : "Full screen"} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={expanded
              ? "M3 8h5V3M16 3v5h5M3 16h5v5M16 21v-5h5"
              : "M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"} /></svg>
          </button>
        </div>
      </div>
    </div>
    <div className="chart-plot">
      {latest && (expanded || relative || displayExponent === undefined) &&
        <span className="chart-unit">{relative ? "bps" : priceUnit(base, quote, unitExponent)}</span>}
      {!latest && <div className="chart-empty" role="status">{loading ? <LoadingValue /> :
        !nativeIdentity ? "Waiting for feed" : failed ? "History unavailable" :
          "Waiting for confirmation"}</div>}
      <div className="chart-canvas" ref={element} tabIndex={latest ? 0 : -1} role="group"
        aria-label="Use the left and right arrow keys to inspect observations" onKeyDown={inspect}
        onBlur={() => setHovered(undefined)} onPointerMoveCapture={event => { if (event.buttons) navigated.current = true; }} />
      {selected && values && <div className="chart-tooltip" role="status"
        style={{ [hovered.left ? "left" : "right"]: 12, [hovered.above ? "top" : "bottom"]: hovered.above ? 18 : 40 }}>
        <time dateTime={new Date(selected.confirmedAtMs).toISOString()}>{exactTime.format(selected.confirmedAtMs)} UTC</time>
        {shown.map(kind => {
          const value = values[kind];
          if (value == null) return null;
          return <div key={kind}><span style={{ color: colors[kind] }}>{names[kind]}</span>
            <b>{reference ? `${basis.format(relativeBps(value, reference))} bp` : exactPrice(value, baseDecimals, quoteDecimals, unitExponent)}</b></div>;
        })}
        {selected.freshnessGapBefore ? <span>Feed resumed after a freshness gap</span>
          : selected.continuityReset && <span>TWAP warm-up restarted</span>}
      </div>}
    </div>
    <div className="chart-meta">
      {failed ? <><span className="chart-status" role="status">{latest ? "Archive updates delayed" : "Sync failed"}</span>
        <button type="button" onClick={retry} disabled={requesting}
          title={history?.retryAtMs ? `Automatic retry after ${clock.format(Number(history.retryAtMs))} UTC` : undefined}>
          {requesting ? "Checking…" : "Retry"}</button></>
        : latest && <>
          <span title={`Pool sampled ${exactTime.format(latest.observedAtMs)} UTC`}>
            {loading ? "Syncing" : "Archived"} {clock.format(latest.confirmedAtMs)} UTC
          </span>
          <span title="Archived after 12 blocks. TWAP values are evaluated at confirmation.">
            {relative && "Change from first pool sample · "}
            {!available.has("twap") && "TWAP warming up · "}
            {visible.length} {visible.length === 1 ? "observation" : "observations"}
            {gaps ? ` · ${gaps} ${gaps === 1 ? "gap" : "gaps"}` : ""}
          </span>
        </>}
    </div>
  </section>;
}
