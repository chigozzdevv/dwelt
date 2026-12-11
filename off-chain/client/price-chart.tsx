import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  LineType,
  createChart,
  type AutoscaleInfo,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type UTCTimestamp,
  type WhitespaceData,
} from "lightweight-charts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PoolPriceReading, PriceReading, ReportPoint } from "../src/index.js";
import { markCandles, reportCandles, reportLine, useDweltHistory } from "./chart-data";
import { formatPrice, displayPrice } from "./market";

const commonIntervals = [{ label: "1m", seconds: 60 }, { label: "5m", seconds: 300 }, { label: "15m", seconds: 900 }];
const reportIntervals = [...commonIntervals.slice(1), { label: "1h", seconds: 3600 }];
const markIntervals = [{ label: "15s", seconds: 15 }, ...commonIntervals];
const rightOffset = 3;
const markColor = "#67d8aa";
const flatColor = "#8d97a6";

export type MarkPoint = ReportPoint;
type ChartBar = (CandlestickData<UTCTimestamp> & { samples?: number }) | (WhitespaceData<UTCTimestamp> & { open?: never });
const formatDirectPrice = (price: number) => price.toFixed(6);

function showLatest(api: IChartApi, count: number, isLine: boolean) {
  if (!count) return;
  const visible = isLine ? Math.min(260, Math.max(95, Math.floor(api.timeScale().width() / 4)))
    : Math.min(100, Math.max(35, Math.floor(api.timeScale().width() / 7)));
  const last = count - 1;
  api.timeScale().setVisibleLogicalRange({ from: Math.max(0, count - visible) - 0.5, to: last + rightOffset });
}

type LinePoint = ReturnType<typeof reportLine>[number];
type LineBar = LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>;

function lineTracks(points: readonly LinePoint[], nowMs: number) {
  const times = new Set<UTCTimestamp>();
  // The renderer connects points in one series even when whitespace separates them.
  const tracks: LineBar[][] = [];
  let segment: LineData<UTCTimestamp>[] = [];
  for (const { time, value, gap } of points) {
    times.add(time);
    segment.push({ time, value });
    if (gap) {
      tracks.push(segment);
      segment = [];
    }
  }
  if (segment.length) tracks.push(segment);
  if (!tracks.length) return { tracks, times: [] as UTCTimestamp[] };

  const start = points[0].time;
  const last = points[points.length - 1].time;
  const end = Math.min(last + 1800, Math.max(last, Math.floor(nowMs / 1000)));
  const step = Math.max(30, Math.ceil((end - start) / 1440 / 30) * 30);
  for (let time = Math.ceil(start / step) * step; time <= end; time += step) times.add(time as UTCTimestamp);
  if (end > last) times.add(end as UTCTimestamp);
  const ordered = [...times].sort((a, b) => a - b);
  const firstTrack = new Map(tracks[0].map(bar => [bar.time, bar]));
  tracks[0] = ordered.map(time => firstTrack.get(time) ?? { time });
  return { tracks, times: ordered };
}

function addMarkLine(api: IChartApi, native: boolean) {
  return api.addSeries(LineSeries, {
    color: markColor, lineWidth: 2, lineType: native ? LineType.Simple : LineType.WithSteps,
    priceFormat: { type: "price", precision: native ? 12 : 6, minMove: native ? 1e-12 : 0.000001 },
    autoscaleInfoProvider: native ? (original: () => AutoscaleInfo | null) => {
      const info = original();
      if (!info?.priceRange) return info;
      const { minValue, maxValue } = info.priceRange;
      const middle = (minValue + maxValue) / 2;
      const padding = Math.max(Math.abs(middle) * 0.0005, 1e-12);
      return { ...info, priceRange: { minValue: Math.min(minValue, middle - padding), maxValue: Math.max(maxValue, middle + padding) } };
    } : undefined,
    lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
  });
}

function checkpointMarks(reading: PoolPriceReading | null, windowMs: number): MarkPoint[] {
  if (!reading) return [];
  const checkpoints = [...reading.checkpoints].sort((a, b) => Number(a.time - b.time));
  const points = checkpoints.flatMap((end) => {
    const start = checkpoints.findLast((point) => point.time <= end.time - BigInt(windowMs));
    if (!start || start.time >= end.time || end.time - start.time > 2n * BigInt(windowMs)) return [];
    return [{ at: end.time, value: (end.cumulative - start.cumulative) / (end.time - start.time) }];
  });
  if (reading.status === "live" && reading.twap !== null) points.push({ at: reading.asOfMs, value: reading.twap });

  return points;
}

export function PriceChart({ reading, pair, baseDecimals, windowMs, observedMarks, direct = false, native = false }: {
  reading: PriceReading | null; pair: string; baseDecimals: number; windowMs: number; observedMarks?: readonly MarkPoint[]; direct?: boolean; native?: boolean;
}) {
  const [interval, setInterval] = useState(direct ? 300 : observedMarks ? 15 : 60);
  const [mode, setMode] = useState<"mark" | "candles">("mark");
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<UTCTimestamp>();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lineSeries = useRef<ISeriesApi<"Line">[]>([]);
  const spot = useRef<IPriceLine | null>(null);
  const range = useRef<{ interval: number; times: readonly UTCTimestamp[] } | null>(null);
  const navigated = useRef(false);
  const history = useDweltHistory(direct, reading);
  const isLine = native || (direct && mode === "mark");
  const nowMs = Math.floor(Date.now() / 1000) * 1000;
  const pool = reading?.kind === "direct" ? null : reading;
  const points = useMemo<LinePoint[]>(() => native
    ? checkpointMarks(pool, windowMs).map(point => ({ time: Math.floor(Number(point.at) / 1000) as UTCTimestamp,
      value: displayPrice(point.value, baseDecimals), gap: false }))
    : isLine ? reportLine(history.reports, nowMs) : [], [native, pool, windowMs, baseDecimals, isLine, history.reports, nowMs]);
  const lines = useMemo(() => lineTracks(points, nowMs), [points, nowMs]);
  const candles = useMemo<ChartBar[]>(() => {
    if (isLine) return [];
    const bars = direct ? reportCandles(history.reports, interval)
      : markCandles(observedMarks ?? checkpointMarks(pool, windowMs), baseDecimals, interval);
    return bars.map(candle => candle.samples !== undefined && candle.open === candle.close
      ? { ...candle, color: flatColor, wickColor: flatColor }
      : candle);
  }, [isLine, direct, history.reports, pool, observedMarks, baseDecimals, interval, windowMs]);
  const times = useMemo(() => isLine ? lines.times : candles.map(candle => candle.time), [isLine, lines.times, candles]);
  const spotPrice = direct || observedMarks ? null : pool?.spot;

  useEffect(() => {
    if (!element.current) return;
    const style = getComputedStyle(element.current);
    const api = createChart(element.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: style.getPropertyValue("--page").trim() || "#101114" },
        textColor: "#9ba1ab", fontFamily: style.fontFamily, fontSize: 11 },
      grid: { horzLines: { color: "#21252d" }, vertLines: { color: "#1c2028" } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { color: "#616a79", labelBackgroundColor: "#323943" }, vertLine: { color: "#616a79", labelBackgroundColor: "#323943" } },
      rightPriceScale: { borderColor: "#282c35", minimumWidth: 66, scaleMargins: { top: 0.08, bottom: 0.09 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#282c35", rightOffset,
        barSpacing: isLine ? 4 : 7, minBarSpacing: isLine ? 1 : 3, maxBarSpacing: isLine ? 28 : 16 },
      localization: { priceFormatter: direct ? formatDirectPrice : formatPrice },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
    });
    if (!isLine) {
      series.current = api.addSeries(CandlestickSeries, {
        priceFormat: direct ? { type: "price", precision: 6, minMove: 0.000001 } : { type: "price", precision: 12, minMove: 1e-12 },
        upColor: "#52cc9c", downColor: "#ef7582", borderVisible: false, wickUpColor: "#52cc9c", wickDownColor: "#ef7582",
        lastValueVisible: !direct, priceLineVisible: !direct,
      });
    }
    api.subscribeCrosshairMove((event) => setHovered(typeof event.time === "number" ? event.time : undefined));
    api.timeScale().subscribeSizeChange(() => {
      if (!navigated.current && range.current) showLatest(api, range.current.times.length, isLine);
    });
    chart.current = api;
    return () => {
      api.remove(); chart.current = null; series.current = null; lineSeries.current = []; spot.current = null; range.current = null;
    };
  }, [direct, isLine, native]);

  useEffect(() => {
    const api = chart.current;
    if (!api) return;
    const scale = api.timeScale();
    const logicalRange = scale.getVisibleLogicalRange();
    const previous = range.current;
    if (previous?.interval !== interval) navigated.current = false;
    scale.applyOptions({ secondsVisible: interval < 60 });
    if (isLine) {
      while (lineSeries.current.length > lines.tracks.length) api.removeSeries(lineSeries.current.pop()!);
      for (const [index, bars] of lines.tracks.entries()) {
        lineSeries.current[index] ??= addMarkLine(api, native);
        lineSeries.current[index].setData(bars);
      }
    } else {
      series.current?.setData(candles);
    }
    if (!times.length) {
      range.current = null;
      return;
    }
    range.current = { interval, times };
    if (!navigated.current) {
      if (previous?.interval !== interval || previous.times[0] !== times[0] || previous.times.length !== times.length) {
        showLatest(api, times.length, isLine);
      }
    } else if (previous && logicalRange) {
      const oldIndex = Math.max(0, Math.min(previous.times.length - 1, Math.ceil(logicalRange.from)));
      const nextIndex = times.findIndex(time => time >= previous.times[oldIndex]);
      const followingLatest = logicalRange.to >= previous.times.length - 1;
      const offset = followingLatest || nextIndex < 0 ? times.length - previous.times.length : nextIndex - oldIndex;
      scale.setVisibleLogicalRange({ from: logicalRange.from + offset, to: logicalRange.to + offset });
    }
  }, [candles, lines.tracks, times, interval, isLine, direct, native]);

  useEffect(() => {
    const data = series.current;
    if (!data) return;
    if (spot.current) data.removePriceLine(spot.current);
    spot.current = spotPrice && candles.length ? data.createPriceLine({
      price: displayPrice(spotPrice, baseDecimals), title: "Spot", color: "#d8a268",
      lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true,
    }) : null;
  }, [spotPrice, candles.length, baseDecimals, direct]);

  useEffect(() => {
    if (!expanded) return;
    function exit(event: KeyboardEvent) { if (event.key === "Escape") setExpanded(false); }
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [expanded]);

  const displayed = hovered === undefined ? candles.at(-1) : candles.find((bar) => bar.time === hovered);
  const candle = displayed?.open !== undefined ? displayed : undefined;
  const format = direct ? formatDirectPrice : formatPrice;
  const sampleCount = candle?.samples;
  const published = history.reports.at(-1);
  const latest = published && published.confirmedAtMs < published.expiresAtMs ? published : undefined;
  const hoveredPoint = hovered === undefined ? undefined : points.findLast(point => point.time <= hovered);
  const mark = hovered === undefined ? native ? points.at(-1)?.value : latest && latest.usdMicros / 1_000_000
    : hoveredPoint?.gap ? undefined : hoveredPoint?.value;
  const intervals = direct ? reportIntervals : markIntervals;
  const hasData = isLine ? points.length > 0 : candles.length > 0;
  const emptyMessage = direct
    ? history.status === "loading" ? "Loading Dwelt reports…"
      : history.status === "unavailable" ? "Report history unavailable"
      : published ? "No usable marks" : "No confirmed reports"
    : reading ? "Waiting for price history" : "No market data";
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label={`${pair} Dwelt mark chart`}>
    <div className="chart-toolbar">
      <div className="chart-options">
        {direct && <div className="chart-intervals" role="group" aria-label="Chart style">
          <button type="button" className={isLine ? "selected" : ""} aria-pressed={isLine}
            onClick={() => { setHovered(undefined); setMode("mark"); }}>Mark</button>
          <button type="button" className={isLine ? "" : "selected"} aria-pressed={!isLine}
            onClick={() => { setHovered(undefined); setMode("candles"); }}>Candles</button>
        </div>}
        {!isLine && <div className="chart-intervals" role="group" aria-label="Chart interval">{intervals.map((item) =>
          <button key={item.seconds} type="button" className={interval === item.seconds ? "selected" : ""}
            aria-pressed={interval === item.seconds} onClick={() => { setHovered(undefined); setInterval(item.seconds); }}>{item.label}</button>,
        )}</div>}
      </div>
      <div className="chart-actions">
        <button type="button" title="Reset chart view" onClick={() => {
          navigated.current = false;
          setHovered(undefined);
          chart.current?.priceScale("right").setAutoScale(true);
          if (chart.current && range.current) showLatest(chart.current, range.current.times.length, isLine);
        }}>Reset</button>
        <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Exit full screen" : "Full screen"}</button>
      </div>
    </div>
    <div className="chart-legend">
      <strong>{pair}</strong><span>{native ? "TWAP checkpoints" : "Dwelt mark"}</span>
      {direct && history.status === "stale" && <span className="chart-status">History delayed</span>}
      {isLine && (mark === undefined ? (hasData || published) && <span>No live mark</span> :
        <><span className="chart-ohlc chart-mark-value"><b>{format(mark)}</b></span>
          {hovered === undefined && latest && latest.expiresAtMs <= nowMs && <span className="chart-status">Expired</span>}
        </>)}
      {sampleCount !== undefined && <span>{sampleCount} {direct ? "report" : "observation"}{sampleCount === 1 ? "" : "s"}</span>}
      {candle && <span className="chart-ohlc">{sampleCount === 1 ? <span>{format(candle.close)}</span> : <>
        <span>O <b>{format(candle.open)}</b></span><span>H <b>{format(candle.high)}</b></span>
        <span>L <b>{format(candle.low)}</b></span><span>C <b>{format(candle.close)}</b></span>
      </>}</span>}
      {displayed && !candle && <span>{direct ? "No reports" : "No observations"}</span>}
    </div>
    <div className="chart-frame">
      {!hasData && <div className="chart-empty" role="status">{emptyMessage}</div>}
      <div className="chart-canvas" ref={element} onPointerDownCapture={() => { navigated.current = true; }}
        onWheelCapture={() => { navigated.current = true; }} />
    </div>
  </section>;
}
