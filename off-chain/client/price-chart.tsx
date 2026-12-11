import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
  type WhitespaceData,
} from "lightweight-charts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PoolPriceReading, PriceReading, ReportPoint } from "../src/index.js";
import { markCandles, useMarketCandles } from "./chart-data";
import { formatPrice, displayPrice } from "./market";

const commonIntervals = [{ label: "1m", seconds: 60 }, { label: "5m", seconds: 300 }, { label: "15m", seconds: 900 }];
const marketIntervals = [...commonIntervals, { label: "1h", seconds: 3600 }];
const markIntervals = [{ label: "15s", seconds: 15 }, ...commonIntervals];
const rightOffset = 3;
const maxMarketIntervals = 1440;

export type MarkPoint = ReportPoint;
type ChartBar = (CandlestickData<UTCTimestamp> & { samples?: number }) | (WhitespaceData<UTCTimestamp> & { open?: never });
const formatDirectPrice = (price: number) => price.toFixed(6);

function showLatest(api: IChartApi, count: number) {
  if (!count) return;
  const visible = Math.min(100, Math.max(35, Math.floor(api.timeScale().width() / 7)));
  const last = count - 1;
  api.timeScale().setVisibleLogicalRange({ from: Math.max(0, count - visible) - 0.5, to: last + rightOffset });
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

export function PriceChart({ reading, pair, baseDecimals, windowMs, observedMarks, direct = false }: {
  reading: PriceReading | null; pair: string; baseDecimals: number; windowMs: number; observedMarks?: readonly MarkPoint[]; direct?: boolean;
}) {
  const [interval, setInterval] = useState(direct ? 300 : observedMarks ? 15 : 60);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<UTCTimestamp>();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const spot = useRef<IPriceLine | null>(null);
  const range = useRef<{ interval: number; first: UTCTimestamp; count: number } | null>(null);
  const navigated = useRef(false);
  const market = useMarketCandles(direct, interval);
  const pool = reading?.kind === "direct" ? null : reading;
  const candles = useMemo<ChartBar[]>(() => {
    if (!direct) return markCandles(observedMarks ?? checkpointMarks(pool, windowMs), baseDecimals, interval);
    const bars: ChartBar[] = [];
    const earliest = (market.candles.at(-1)?.time ?? 0) - (maxMarketIntervals - 1) * interval;
    for (const candle of market.candles) {
      if (candle.time < earliest) continue;
      const previous = bars.at(-1)?.time;
      if (previous !== undefined) {
        for (let time = previous + interval; time < candle.time; time += interval) bars.push({ time: time as UTCTimestamp });
      }
      bars.push(candle);
    }
    return bars;
  }, [direct, market.candles, pool, observedMarks, baseDecimals, interval, windowMs]);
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
        barSpacing: 7, minBarSpacing: 3, maxBarSpacing: 16 },
      localization: { priceFormatter: direct ? formatDirectPrice : formatPrice },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
    });
    const data = api.addSeries(CandlestickSeries, {
      priceFormat: direct ? { type: "price", precision: 6, minMove: 0.000001 } : { type: "price", precision: 12, minMove: 1e-12 },
      upColor: "#52cc9c", downColor: "#ef7582", borderVisible: false, wickUpColor: "#52cc9c", wickDownColor: "#ef7582",
    });
    api.subscribeCrosshairMove((event) => setHovered(typeof event.time === "number" ? event.time : undefined));
    api.timeScale().subscribeSizeChange(() => {
      if (!navigated.current && range.current) showLatest(api, range.current.count);
    });
    chart.current = api;
    series.current = data;
    return () => { api.remove(); chart.current = null; series.current = null; spot.current = null; range.current = null; };
  }, [direct]);

  useEffect(() => {
    const api = chart.current;
    if (!api) return;
    const scale = api.timeScale();
    const logicalRange = scale.getVisibleLogicalRange();
    const previous = range.current;
    if (previous?.interval !== interval) navigated.current = false;
    scale.applyOptions({ secondsVisible: interval < 60 });
    series.current?.setData(candles);
    if (!candles.length) {
      range.current = null;
      return;
    }
    const first = candles[0].time;
    range.current = { interval, first, count: candles.length };
    if (!navigated.current) {
      if (previous?.interval !== interval || previous.first !== first || previous.count !== candles.length) showLatest(api, candles.length);
    } else if (previous && logicalRange) {
      const followingLatest = logicalRange.to >= previous.count - 1;
      const offset = followingLatest ? candles.length - previous.count : (previous.first - first) / interval;
      scale.setVisibleLogicalRange({ from: logicalRange.from + offset, to: logicalRange.to + offset });
    }
  }, [candles, interval, direct]);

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
  const intervals = direct ? marketIntervals : markIntervals;
  const emptyMessage = direct
    ? market.status === "loading" ? "Loading Coinbase spot history…" : "Coinbase spot history unavailable"
    : reading ? "Waiting for price history" : "No market data";
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label={`${pair} ${direct ? "spot" : "price"} chart`}>
    <div className="chart-toolbar">
      <div className="chart-intervals" aria-label="Chart interval">{intervals.map((item) =>
        <button key={item.seconds} type="button" className={interval === item.seconds ? "selected" : ""}
          aria-pressed={interval === item.seconds} onClick={() => { setHovered(undefined); setInterval(item.seconds); }}>{item.label}</button>,
      )}</div>
      <div className="chart-actions">
        <button type="button" title="Reset chart view" onClick={() => {
          navigated.current = false;
          setHovered(undefined);
          series.current?.priceScale().setAutoScale(true);
          if (chart.current && range.current) showLatest(chart.current, range.current.count);
        }}>Reset</button>
        <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Exit full screen" : "Full screen"}</button>
      </div>
    </div>
    <div className="chart-legend">
      <strong>{pair}</strong><span>{direct ? "Coinbase spot" : "Dwelt mark"}</span>
      {direct && market.status === "stale" && <span className="chart-status">Delayed</span>}
      {sampleCount !== undefined && <span>{sampleCount} observation{sampleCount === 1 ? "" : "s"}</span>}
      {candle && <span className="chart-ohlc">{sampleCount === 1 ? <span>{format(candle.close)}</span> : <>
        <span>O <b>{format(candle.open)}</b></span><span>H <b>{format(candle.high)}</b></span>
        <span>L <b>{format(candle.low)}</b></span><span>C <b>{format(candle.close)}</b></span>
      </>}</span>}
      {displayed && !candle && <span>{direct ? "No trades" : "No observations"}</span>}
    </div>
    <div className="chart-frame">
      {!candles.length && <div className="chart-empty" role="status">{emptyMessage}</div>}
      <div className="chart-canvas" ref={element} onPointerDownCapture={() => { navigated.current = true; }}
        onWheelCapture={() => { navigated.current = true; }} />
    </div>
  </section>;
}
