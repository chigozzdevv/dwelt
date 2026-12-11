import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PoolPriceReading, PriceReading, ReportPoint } from "../src/index.js";
import { markCandles } from "./chart-data";
import { formatPrice, displayPrice } from "./market";

const intervals = [{ label: "15s", seconds: 15 }, { label: "1m", seconds: 60 }, { label: "5m", seconds: 300 }, { label: "15m", seconds: 900 }];

export type MarkPoint = ReportPoint;
const formatDirectPrice = (price: number) => price.toFixed(6);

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
  const range = useRef<{ interval: number; first: UTCTimestamp } | null>(null);
  const navigated = useRef(false);
  const pool = reading?.kind === "direct" ? null : reading;
  const candles = useMemo(() => markCandles(observedMarks ?? checkpointMarks(pool, windowMs), baseDecimals, interval),
    [pool, observedMarks, baseDecimals, interval, windowMs]);
  const spotPrice = observedMarks ? null : pool?.spot;

  useEffect(() => {
    if (!element.current) return;
    const api = createChart(element.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#101114" }, textColor: "#9ba1ab", fontFamily: getComputedStyle(element.current).fontFamily, fontSize: 11 },
      grid: { horzLines: { color: "#20242c" }, vertLines: { color: "#20242c" } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { color: "#616a79", labelBackgroundColor: "#323943" }, vertLine: { color: "#616a79", labelBackgroundColor: "#323943" } },
      rightPriceScale: { borderColor: "#282c35", minimumWidth: 75, scaleMargins: { top: 0.13, bottom: 0.12 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#282c35", rightOffset: 4, minBarSpacing: 4, maxBarSpacing: 26 },
      localization: { priceFormatter: direct ? formatDirectPrice : formatPrice },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
    });
    const data = api.addSeries(CandlestickSeries, {
      priceFormat: direct ? { type: "price", precision: 6, minMove: 0.000001 } : { type: "price", precision: 12, minMove: 1e-12 },
      upColor: "#52cc9c", downColor: "#ef7582", borderVisible: false, wickUpColor: "#52cc9c", wickDownColor: "#ef7582",
    });
    api.subscribeCrosshairMove((event) => setHovered(typeof event.time === "number" ? event.time : undefined));
    chart.current = api;
    series.current = data;
    return () => { api.remove(); chart.current = null; series.current = null; spot.current = null; range.current = null; };
  }, [direct]);

  useEffect(() => {
    chart.current?.timeScale().applyOptions({ secondsVisible: interval < 60 });
    series.current?.setData(candles);
    if (!candles.length) return;
    const first = candles[0].time;
    const previous = range.current;
    if (previous?.interval !== interval) navigated.current = false;
    if (!navigated.current && (previous?.interval !== interval || first < previous.first)) chart.current?.timeScale().fitContent();
    range.current = { interval, first };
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
  const candle = displayed?.samples !== undefined ? displayed : undefined;
  const format = direct ? formatDirectPrice : formatPrice;
  const unit = direct ? "report" : "observation";
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label="Dwelt price chart">
    <div className="chart-toolbar">
      <div className="chart-intervals" aria-label="Chart interval">{intervals.map((item) =>
        <button key={item.seconds} type="button" className={interval === item.seconds ? "selected" : ""}
          aria-pressed={interval === item.seconds} onClick={() => { setHovered(undefined); setInterval(item.seconds); }}>{item.label}</button>,
      )}</div>
      <div className="chart-actions">
        <button type="button" title="Reset chart view" onClick={() => {
          navigated.current = false;
          series.current?.priceScale().setAutoScale(true);
          chart.current?.timeScale().fitContent();
        }}>Reset</button>
        <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Exit full screen" : "Full screen"}</button>
      </div>
    </div>
    <div className="chart-frame">
      <div className="chart-legend">
        <strong>{pair}</strong><span>{direct ? "Published Dwelt marks" : observedMarks ? "USD marks observed this session" : "Dwelt mark"}</span>
        {candle && <>
          <span className="chart-ohlc">{candle.samples === 1 ? format(candle.close) :
            `O\u00a0${format(candle.open)} · H\u00a0${format(candle.high)} · L\u00a0${format(candle.low)} · C\u00a0${format(candle.close)}`}</span>
          <span>{candle.samples} {unit}{candle.samples === 1 ? "" : "s"}</span>
        </>}
        {displayed && !candle && <span>{direct ? "No report data" : "No observations"}</span>}
      </div>
      {!candles.length && <div className="chart-empty">{reading ? "Waiting for price history" : "No market data"}</div>}
      <div className="chart-canvas" ref={element} onPointerDownCapture={() => { navigated.current = true; }}
        onWheelCapture={() => { navigated.current = true; }} />
    </div>
  </section>;
}
