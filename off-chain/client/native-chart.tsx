import {
  ColorType, CrosshairMode, LineSeries, LineType, createChart,
  type AutoscaleInfo, type IChartApi, type ISeriesApi, type LineData, type UTCTimestamp, type WhitespaceData,
} from "lightweight-charts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { nativeLines, useNativeHistory, type NativeIdentity } from "./chart-data";
import { displayPrice } from "./market";

const colors = { pool: "#d7a265", confirmed: "#758cc4", twap: "#67d8aa" };
const ranges = [{ label: "1h", ms: 3_600_000 }, { label: "3h", ms: 10_800_000 }, { label: "All", ms: Infinity }];
type Track = { kind: keyof typeof colors; points: readonly LineData<UTCTimestamp>[] };
const precise = (value: number) => Number(value.toPrecision(9)).toLocaleString("en-US", { maximumFractionDigits: 20 });
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });

export function NativeChart({ pair, baseDecimals, quoteDecimals = 6, windowMs, nativeIdentity }: {
  pair: string; baseDecimals: number; quoteDecimals?: number; windowMs: number; nativeIdentity?: NativeIdentity;
}) {
  const history = useNativeHistory(nativeIdentity);
  const [rangeMs, setRangeMs] = useState(Infinity);
  const [relative, setRelative] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<UTCTimestamp>();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Line">[]>([]);
  const navigated = useRef(false);
  const identity = nativeIdentity ? nativeIdentity.policyId + nativeIdentity.feedName : "";
  const points = history?.points;
  const visible = useMemo(() => {
    if (!points?.length) return [];
    const start = points[points.length - 1].confirmedAtMs - rangeMs;
    return points.filter(point => point.confirmedAtMs >= start);
  }, [points, rangeMs]);
  const lines = useMemo(() => nativeLines(visible, history?.maxStalenessMs ?? 0, baseDecimals, Date.now(), quoteDecimals),
    [visible, history?.maxStalenessMs, baseDecimals, quoteDecimals]);
  const reference = points?.length ? displayPrice(points[0].samplePrice, baseDecimals, quoteDecimals) : 1;
  const tracks = useMemo<Track[]>(() => [
    { kind: "pool", points: lines.samples },
    ...lines.confirmed.map(track => ({ kind: "confirmed" as const, points: track })),
    ...lines.twaps.map(track => ({ kind: "twap" as const, points: track })),
  ], [lines]);
  const latest = points?.at(-1);
  const selected = hovered === undefined ? latest : points?.find(point => Math.floor(point.confirmedAtMs / 1000) === hovered);

  useEffect(() => {
    navigated.current = false;
    setHovered(undefined);
  }, [identity, rangeMs, relative]);

  useEffect(() => {
    if (!element.current) return;
    const style = getComputedStyle(element.current);
    const api = createChart(element.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: style.getPropertyValue("--page").trim() || "#101114" },
        textColor: "#9ba1ab", fontFamily: style.fontFamily, fontSize: 11 },
      grid: { horzLines: { color: "#21252d" }, vertLines: { color: "#1c2028" } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { color: "#616a79", labelBackgroundColor: "#323943" },
        vertLine: { color: "#616a79", labelBackgroundColor: "#323943" } },
      rightPriceScale: { borderColor: "#282c35", minimumWidth: relative ? 68 : 124, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#282c35", rightOffset: 2,
        barSpacing: 16, minBarSpacing: 1, maxBarSpacing: 40 },
      localization: { priceFormatter: relative ? (value: number) =>
        `${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 })} bp` : precise },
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
    while (series.current.length) api.removeSeries(series.current.pop()!);
    const convert = (value: number) => relative ? (value / reference - 1) * 10_000 : value;
    const allValues = tracks.flatMap(track => track.points.map(point => convert(point.value)));
    const magnitude = Math.max(...allValues.map(Math.abs), 1e-20);
    const precision = relative ? 3 : Math.min(20, Math.max(0, 8 - Math.floor(Math.log10(magnitude))));
    const minMove = 10 ** -precision;
    const times = tracks.flatMap(track => track.points.map(point => point.time));
    const first = times.length ? Math.min(...times) : 0;
    const last = times.length ? Math.max(...times) : 0;
    const step = Math.max(30, Math.ceil((last - first) / 1_440 / 30) * 30);
    const grid = new Set(times);
    for (let at = Math.ceil(first / step) * step; at <= last; at += step) grid.add(at as UTCTimestamp);
    for (const [index, track] of tracks.entries()) {
      const line = api.addSeries(LineSeries, {
        color: colors[track.kind], lineWidth: track.kind === "twap" ? 2 : 1,
        lineType: track.kind === "confirmed" ? LineType.WithSteps : LineType.Simple,
        lineVisible: track.kind !== "pool", pointMarkersVisible: track.kind !== "confirmed", pointMarkersRadius: track.kind === "pool" ? 3 : 2,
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
      });
      const values = track.points.map(point => ({ time: point.time, value: convert(point.value) }));
      if (index === 0) {
        const samples = new Map(values.map(point => [point.time, point]));
        line.setData([...grid].sort((a, b) => a - b).map<LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>>(time => samples.get(time) ?? { time }));
      } else line.setData(values);
      series.current.push(line);
    }
    if (!navigated.current) api.timeScale().fitContent();
    else if (visibleRange) api.timeScale().setVisibleRange(visibleRange);
  }, [tracks, reference, relative, identity]);

  useEffect(() => {
    if (!expanded) return;
    function exit(event: KeyboardEvent) { if (event.key === "Escape") setExpanded(false); }
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [expanded]);

  const loading = !history || history.status === "loading";
  const failed = history?.status === "unavailable" || history?.status === "stale";
  const values = selected && { pool: selected.samplePrice, confirmed: selected.price, twap: selected.twapAtConfirmation };
  const rangeBps = lines.samples.length ? (Math.max(...lines.samples.map(point => point.value)) /
    Math.min(...lines.samples.map(point => point.value)) - 1) * 10_000 : 0;
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label={`${pair} native feed history`}>
    <div className="chart-toolbar">
      <div className="chart-options">
        <div className="chart-intervals" role="group" aria-label="History range">{ranges.map(range =>
          <button key={range.label} type="button" className={rangeMs === range.ms ? "selected" : ""}
            aria-pressed={rangeMs === range.ms} onClick={() => setRangeMs(range.ms)}>{range.label}</button>)}</div>
        <div className="chart-intervals" role="group" aria-label="Price scale">
          <button type="button" className={!relative ? "selected" : ""} aria-pressed={!relative} onClick={() => setRelative(false)}>Price</button>
          <button type="button" title="Change in basis points from the first archived pool sample" className={relative ? "selected" : ""}
            aria-pressed={relative} onClick={() => setRelative(true)}>Δ bps</button>
        </div>
      </div>
      <div className="chart-actions">
        <button type="button" title="Reset chart view" aria-label="Reset chart view" onClick={() => {
          navigated.current = false; setHovered(undefined); chart.current?.priceScale("right").setAutoScale(true); chart.current?.timeScale().fitContent();
        }}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 10a9 9 0 1 1 2 8M3 4v6h6" /></svg></button>
        <button type="button" title={expanded ? "Exit full screen" : "Full screen"} aria-label={expanded ? "Exit full screen" : "Full screen"}
          aria-pressed={expanded} onClick={() => setExpanded(!expanded)}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5" /></svg></button>
      </div>
    </div>
    <div className="chart-frame native-frame">
      <div className="chart-legend native-legend">
        <strong>{pair}</strong>
        <span>{relative ? "Change from first sample · bps · UTC" : "Confirmed feed history · UTC"}</span>
        {hovered !== undefined && selected && <span title={`Pool observed ${clock(selected.observedAtMs)}`}>{clock(selected.confirmedAtMs)}</span>}
        <div className="chart-ohlc">{(["pool", "confirmed", "twap"] as const).map(kind => <span key={kind}>
          <i aria-hidden="true" style={{ background: colors[kind] }} />
          {kind === "pool" ? "Pool sample" : kind === "confirmed" ? "Confirmed" : `${Math.round(windowMs / 60_000)}m TWAP`}
          <b>{values?.[kind] !== undefined && values[kind] !== null ? precise(displayPrice(values[kind]!, baseDecimals, quoteDecimals)) : "—"}</b>
        </span>)}</div>
        {failed ? <span className="chart-status" role="status">History delayed</span> : loading ? <span>Syncing history…</span> :
          <span title="Archived after 12 blocks. Pool samples are discrete observations, and TWAP points are evaluated at confirmation.">
            {visible.length} observations · {rangeBps.toFixed(2)} bp range
          </span>}
      </div>
      {!visible.length && <div className="chart-empty" role="status">{loading ? "Loading confirmed Dwelt observations…" : "Confirmed history unavailable"}</div>}
      <div className="chart-canvas" ref={element} onPointerDownCapture={() => { navigated.current = true; }}
        onWheelCapture={() => { navigated.current = true; }} />
    </div>
  </section>;
}
