import { useEffect, useId, useMemo, useRef, useState } from "react";

const minutes = 3;
const windowSize = 30 / minutes;
const checkpointEvery = Math.ceil(5 / minutes);
const priorWindow = [1.148, 1.149, 1.152, 1.161, 1.175, 1.175, 1.172, 1.163, 1.156, 1.156];
const normal = [
  1.16, 1.174, 1.17, 1.186, 1.197, 1.193, 1.223, 1.212, 1.233, 1.20,
  1.20, 1.20, 1.20, 1.20, 1.184, 1.177, 1.18, 1.20, 1.20, 1.20,
  1.208, 1.208, 1.208, 1.208, 1.23, 1.216, 1.234, 1.245, 1.261, 1.248,
  1.269, 1.30, 1.288, 1.27, 1.258, 1.271, 1.254, 1.237, 1.242, 1.26, 1.252,
];
const raised = [
  1.36, 1.40, 1.391, 1.421, 1.416, 1.438, 1.41, 1.391, 1.398, 1.42,
  1.43, 1.446, 1.429, 1.429, 1.427, 1.436, 1.441, 1.426, 1.415, 1.411, 1.411,
];
const start = 20;
const releaseAt = 34;
const tracks = [
  { key: "spot", name: "Pool spot", color: "var(--coral)" },
  { key: "confirmed", name: "Confirmed", color: "var(--blue)" },
  { key: "twap", name: "TWAP", color: "var(--mint)" },
] as const;
const loan = { tokens: 100, maxLtv: 60, request: 80 };
const priceFormat = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const limitFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

export function lendingExample(price: number) {
  const limit = loan.tokens * price * loan.maxLtv / 100;
  return { limit, withinLimit: loan.request <= limit };
}

type Scenario = "example" | "spike" | "sustain" | "release";

function endFrame(mode: Scenario, drop: number) {
  const last = normal.length - 1;
  if (mode === "spike") return 36;
  if (mode !== "release") return last;
  return Math.max(last, drop + windowSize + 1) + windowSize;
}

export function illustration(mode: Scenario, drop = releaseAt) {
  const prices = [...priorWindow];
  let confirmed = prices.at(-1)!;
  let pending = confirmed;
  return Array.from({ length: endFrame(mode, drop) + 1 }, (_, i) => {
    const base = mode === "spike" && i >= 9 && i <= 24 ? 1.20 : normal[Math.min(i, normal.length - 1)];
    const spike = mode === "example" && i === 12 || mode === "spike" && i === 22;
    const held = i >= start && mode !== "spike" && (mode === "sustain" || i < drop);
    const spot = spike ? 1.50 : held ? raised[i - start] : base;
    const target = [confirmed, pending, spot].sort((a, b) => a - b)[1];
    // The latest checkpoint at least 30 minutes old alternates between 30 and 33 minutes.
    const span = windowSize + i % checkpointEvery;
    const twap = prices.slice(-span).reduce((sum, price) => sum + price, 0) / span;
    const step = confirmed * .005 * minutes;
    confirmed = Math.min(confirmed + step, Math.max(confirmed - step, target));
    pending = spot;
    prices.push(confirmed);
    return { minute: i * minutes, windowMinutes: span * minutes, spot, confirmed, twap, spike };
  });
}

type Gesture = "tap" | "scroll" | "seek";

export function touchGesture(dx: number, dy: number): Gesture {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return "tap";
  return Math.abs(dx) > Math.abs(dy) ? "seek" : "scroll";
}

export function HoldSim() {
  const [mode, setMode] = useState<Scenario>("spike");
  const [drop, setDrop] = useState(releaseAt);
  const [frame, setFrame] = useState(endFrame("spike", releaseAt));
  const [hover, setHover] = useState<number>();
  const [selection, setSelection] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [width, setWidth] = useState(880);
  const plot = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; gesture: Gesture } | null>(null);
  const clipId = useId();
  const points = useMemo(() => illustration(mode, drop), [mode, drop]);
  const last = points.length - 1;
  const spike = points.findIndex(entry => entry.spike);
  const selected = selection ?? (mode === "spike" && frame === last ? spike : last);
  const index = Math.min(hover ?? selected, Math.floor(frame));
  const point = points[index];
  const spotLoan = lendingExample(point.spot);
  const dweltLoan = lendingExample(point.twap);
  const compact = width < 460;
  const height = compact ? 200 : 237;
  const right = width - 42;
  const bottom = height - 32;
  const x = (i: number) => 7 + (right - 7) * i / last;
  const y = (n: number) => bottom - (n - 1.1) / .4 * (bottom - 34);
  const tick = Math.ceil(last / (compact ? 4 : 8));
  const cursorX = Math.max(24, x(index));
  const showCursor = index < last;
  const showRelease = mode === "sustain" && (selection ?? frame) >= start;
  const reading = tracks.map(({ key, name }) =>
    (key === "twap" ? point.windowMinutes + " minute TWAP" : name) + " " + point[key].toFixed(4)
  ).join(", ");

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(160, Math.round(entry.contentRect.width))));
    observer.observe(plot.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    let animation = 0;
    let time = performance.now();
    const tick = (now: number) => {
      const delta = Math.min(64, now - time) / 235;
      time = now;
      setFrame(previous => Math.min(last, previous + delta));
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animation);
  }, [playing, last]);
  useEffect(() => { if (frame >= last) setPlaying(false); }, [frame, last]);

  function run(next: Scenario, from: number, dropAt = releaseAt) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setHover(undefined);
    setSelection(undefined);
    setMode(next);
    setDrop(dropAt);
    const end = endFrame(next, dropAt);
    setFrame(reduced ? end : from);
    setPlaying(!reduced && from < end);
  }

  function release() {
    const at = selection ?? frame;
    run("release", at, Math.floor(at) + 1);
  }

  function seek(to: number) {
    setPlaying(false);
    setHover(undefined);
    setSelection(Math.max(0, Math.min(last, to)));
    setFrame(last);
  }

  function position(clientX: number) {
    const px = clientX - plot.current!.getBoundingClientRect().left;
    return Math.max(0, Math.min(last, Math.round((px - x(0)) / (right - x(0)) * last)));
  }

  const paths = useMemo(() => {
    function line(key: typeof tracks[number]["key"]) {
      return points.map((sample, i) => {
        const coords = x(i) + " " + y(sample[key]);
        if (!i) return "M" + coords;
        return key === "confirmed" ? "H" + x(i) + "V" + y(sample[key]) : "L" + coords;
      }).join("");
    }
    return { twap: line("twap"), spot: line("spot"), confirmed: line("confirmed") };
  }, [points, width, height]);

  return <div className="sim" role="group" aria-label="Loan simulation">
    <div className="sim-head">
      <div className="sim-options" role="group" aria-label="Price scenarios">
        <button type="button" aria-pressed={mode === "spike"}
          onClick={() => run("spike", 17)}>One spike</button>
        <button type="button" aria-pressed={mode === "sustain" || mode === "release"}
          onClick={() => run("sustain", 17)}>Sustained rise</button>
        <button type="button" aria-pressed={mode === "example"}
          onClick={() => run("example", endFrame("example", releaseAt))}>Overview</button>
      </div>
      <div className="sim-controls">
        <button type="button" aria-label={playing ? "Pause illustration" : frame === last ? "Replay illustration" : "Play illustration"}
          title={playing ? "Pause" : frame === last ? "Replay" : "Play"}
          onClick={() => {
            setSelection(undefined);
            setHover(undefined);
            if (frame === last) setFrame(0);
            setPlaying(!playing);
          }}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d={playing ? "M7 5v10M13 5v10" : "m7 4 9 6-9 6z"} /></svg>
        </button>
      </div>
    </div>
    <dl className="sim-prices">
      {tracks.map(({ key, name, color }) => <div key={key}>
        <dt title={key === "twap" ? `${point.windowMinutes}-minute time-weighted average price` : undefined}>
          <i style={{ background: color }} />{name}
        </dt>
        <dd>{priceFormat.format(point[key])} <span>ADA</span></dd>
      </div>)}
    </dl>
    <div className="sim-chart">
      <div className="sim-plot" ref={plot} role="slider" aria-label="Illustrative price history" tabIndex={0}
        aria-valuemin={0} aria-valuemax={last * minutes} aria-valuenow={point.minute}
        aria-valuetext={`${point.minute} minutes, ${reading} ADA. Spot limit ${spotLoan.limit.toFixed(2)} ADA. Dwelt limit ${dweltLoan.limit.toFixed(2)} ADA.`}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          drag.current = { x: event.clientX, y: event.clientY, gesture: event.pointerType === "touch" ? "tap" : "seek" };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!event.isPrimary) return;
          const start = drag.current;
          if (!start) {
            if (!playing && event.pointerType !== "touch") setHover(position(event.clientX));
            return;
          }
          if (start.gesture === "tap") start.gesture = touchGesture(event.clientX - start.x, event.clientY - start.y);
          if (start.gesture === "seek") seek(position(event.clientX));
        }}
        onPointerUp={event => {
          if (!event.isPrimary || event.button !== 0) return;
          if (drag.current && drag.current.gesture !== "scroll") seek(position(event.clientX));
          drag.current = null;
        }}
        onLostPointerCapture={event => { if (event.isPrimary) drag.current = null; }}
        onPointerCancel={event => {
          if (event.isPrimary) drag.current = null;
          setHover(undefined);
        }}
        onPointerLeave={() => setHover(undefined)} onBlur={() => setHover(undefined)}
        onKeyDown={event => {
          const positions: Record<string, number> = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: last };
          if (!Object.hasOwn(positions, event.key)) return;
          event.preventDefault();
          seek(positions[event.key]);
        }}>
        <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <defs>
            <clipPath id={clipId}><rect width={x(frame) + 1} height={bottom} /></clipPath>
            <linearGradient id="twap-wash" x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="#4eeab3" stopOpacity=".22" /><stop offset="1" stopColor="#4eeab3" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[1.1,1.2,1.3,1.4,1.5].map(value => <g key={value}>
            <path stroke="#283233" strokeDasharray="2 4" d={`M7 ${y(value)}H${right}`} />
            <text x={width - 1} y={y(value) + 4} textAnchor="end">{value.toFixed(2)}</text>
          </g>)}
          {points.filter((_, i) => (i === last || i % tick === 0 && x(last) - x(i) >= 39) &&
            (!showCursor || Math.abs(x(i) - cursorX) > 42)).map(({minute}) =>
            <text key={minute} x={x(minute / minutes)} y={height - 6} textAnchor={!minute ? "start" : "middle"}>{minute}m</text>)}
          <g clipPath={`url(#${clipId})`}>
            <path d={paths.twap + `V${bottom}H7Z`} fill="url(#twap-wash)" />
            {tracks.map(({key, color}) => <path key={key} stroke={color} d={paths[key]} strokeLinejoin="round"
              fill="none" strokeWidth={key === "twap" ? 2.8 : 1.65} opacity={key === "twap" ? 1 : .86} />)}
          </g>
          {spike >= 0 && frame >= spike + 1 && <g>
            <circle cx={x(spike)} cy={y(points[spike].spot)} r="4" stroke="#ffb08b" strokeWidth="1.7" fill="#101617" />
            <text x={x(spike)} y="18" textAnchor={spike > last * .8 ? "end" : "middle"} className="spike-label">Spike filtered</text>
          </g>}
          {showCursor && <g>
            <path d={`M${x(index)} 28V${bottom}`} stroke="#859897" strokeDasharray="3 5" />
            <rect x={cursorX - 24} y={bottom + 5} width="48" height="26" rx="4" fill="#253331" />
            <text x={cursorX} y={height - 10} textAnchor="middle" className="time-label">{point.minute}m</text>
          </g>}
          {tracks.map(({key,color}) => <circle key={key} cx={x(index)} cy={y(point[key])} r={key === "twap" ? 4.5 : 3.5} fill={color} stroke="#101617" strokeWidth="1.5" />)}
        </svg>
      </div>
      {showRelease && <button type="button" className="end-rise" onClick={release}>
        End rise
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m2 3 12 10m-7 0h7V6" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>}
    </div>
    <div className="sim-foot">
      <div className="loan-terms">
        <h3>{loan.request} ADA loan simulation</h3>
        <p>{loan.tokens} tokens at {loan.maxLtv}% LTV</p>
      </div>
      <dl className="loan-results" aria-live={playing ? "off" : "polite"} aria-atomic="true">
        <LoanResult label="Pool spot limit" result={spotLoan} />
        <LoanResult label="Dwelt limit" result={dweltLoan} />
      </dl>
    </div>
  </div>;
}

function LoanResult({ label, result }: { label: string; result: ReturnType<typeof lendingExample> }) {
  return <div>
    <dt>{label}</dt>
    <dd>{limitFormat.format(result.limit)} ADA
      <span className={result.withinLimit ? "allowed" : "blocked"}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d={result.withinLimit ? "M2.5 8.5 6 12l7.5-8" : "M4 4l8 8M12 4l-8 8"} />
        </svg>
        {result.withinLimit ? "Allowed" : "Blocked"}
      </span>
    </dd>
  </div>;
}
