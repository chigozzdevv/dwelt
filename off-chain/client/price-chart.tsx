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
} from "lightweight-charts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PriceReading } from "../src/index.js";
import { formatPrice, priceInAda } from "./market";

const intervals = [{ label: "1m", seconds: 60 }, { label: "5m", seconds: 300 }, { label: "15m", seconds: 900 }];

function candlesFrom(reading: PriceReading | null, baseDecimals: number, interval: number, windowMs: number) {
  if (!reading) return [];
  const checkpoints = [...reading.checkpoints].sort((a, b) => Number(a.time - b.time));
  const points = checkpoints.flatMap((end) => {
    const start = checkpoints.findLast((point) => point.time <= end.time - BigInt(windowMs));
    if (!start || start.time >= end.time) return [];
    return [{ at: end.time, value: (end.cumulative - start.cumulative) / (end.time - start.time) }];
  });
  if (reading.twap !== null) points.push({ at: reading.asOfMs, value: reading.twap });

  const candles = new Map<number, CandlestickData<UTCTimestamp>>();
  for (const point of points.sort((a, b) => Number(a.at - b.at))) {
    const time = Math.floor(Number(point.at) / (1000 * interval)) * interval as UTCTimestamp;
    const price = priceInAda(point.value, baseDecimals);
    if (!Number.isFinite(price) || price <= 0) continue;
    const previous = candles.get(time);
    candles.set(time, previous ? { ...previous, close: price, high: Math.max(previous.high, price), low: Math.min(previous.low, price) }
      : { time, open: price, high: price, low: price, close: price });
  }
  return [...candles.values()];
}

export function PriceChart({ reading, symbol, baseDecimals, windowMs }: { reading: PriceReading | null; symbol: string; baseDecimals: number; windowMs: number }) {
  const [interval, setInterval] = useState(intervals[0].seconds);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<CandlestickData<UTCTimestamp>>();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const spot = useRef<IPriceLine | null>(null);
  const range = useRef<number | null>(null);
  const candles = useMemo(() => candlesFrom(reading, baseDecimals, interval, windowMs), [reading, baseDecimals, interval, windowMs]);

  useEffect(() => {
    if (!element.current) return;
    const api = createChart(element.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#101114" }, textColor: "#9ba1ab", fontFamily: "inherit", fontSize: 11 },
      grid: { horzLines: { color: "#20242c" }, vertLines: { color: "#20242c" } },
      crosshair: { mode: CrosshairMode.Normal, horzLine: { color: "#616a79", labelBackgroundColor: "#323943" }, vertLine: { color: "#616a79", labelBackgroundColor: "#323943" } },
      rightPriceScale: { borderColor: "#282c35", minimumWidth: 75, scaleMargins: { top: 0.13, bottom: 0.12 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#282c35", rightOffset: 4, minBarSpacing: 4, maxBarSpacing: 26 },
      localization: { priceFormatter: formatPrice },
      handleScroll: { mouseWheel: false, vertTouchDrag: false },
    });
    const data = api.addSeries(CandlestickSeries, {
      upColor: "#52cc9c", downColor: "#ef7582", borderVisible: false, wickUpColor: "#52cc9c", wickDownColor: "#ef7582",
    });
    api.subscribeCrosshairMove((event) => setHovered(event.seriesData.get(data) as CandlestickData<UTCTimestamp> | undefined));
    chart.current = api;
    series.current = data;
    return () => { api.remove(); chart.current = null; series.current = null; spot.current = null; range.current = null; };
  }, []);

  useEffect(() => {
    series.current?.setData(candles);
    if (candles.length && range.current !== interval) {
      chart.current?.timeScale().fitContent();
      range.current = interval;
    }
  }, [candles, interval]);

  useEffect(() => {
    const data = series.current;
    if (!data) return;
    if (spot.current) data.removePriceLine(spot.current);
    spot.current = reading?.spot && candles.length ? data.createPriceLine({
      price: priceInAda(reading.spot, baseDecimals), title: "Spot", color: "#d8a268",
      lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true,
    }) : null;
  }, [reading?.spot, candles.length, baseDecimals]);

  useEffect(() => {
    if (!expanded) return;
    function exit(event: KeyboardEvent) { if (event.key === "Escape") setExpanded(false); }
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [expanded]);

  const displayed = hovered ?? candles.at(-1);
  return <section className={`chart-panel${expanded ? " chart-expanded" : ""}`} aria-label="Dwelt price chart">
    <div className="chart-toolbar">
      <div className="chart-intervals" aria-label="Chart interval">{intervals.map((item) =>
        <button key={item.seconds} type="button" className={interval === item.seconds ? "selected" : ""}
          aria-pressed={interval === item.seconds} onClick={() => { setHovered(undefined); setInterval(item.seconds); }}>{item.label}</button>,
      )}</div>
      <div className="chart-actions">
        <button type="button" title="Reset chart view" onClick={() => chart.current?.timeScale().fitContent()}>Reset</button>
        <button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Exit full screen" : "Full screen"}</button>
      </div>
    </div>
    <div className="chart-frame">
      <div className="chart-legend">
        <strong>{symbol}/ADA</strong><span>Dwelt mark</span>
        {displayed && <span className="chart-ohlc">O {formatPrice(displayed.open)} · H {formatPrice(displayed.high)} · L {formatPrice(displayed.low)} · C {formatPrice(displayed.close)}</span>}
      </div>
      {!candles.length && <div className="chart-empty">{reading ? "Waiting for price history" : "No market data"}</div>}
      <div className="chart-canvas" ref={element} />
    </div>
  </section>;
}
