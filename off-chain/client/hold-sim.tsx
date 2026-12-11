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
  { key: "twap", name: "30–33m TWAP", color: "#76e7be" },
  { key: "confirmed", name: "Confirmed", color: "#93b8ff" },
  { key: "spot", name: "Pool spot", color: "#ffb08b" },
] as const;
type Scenario = "example" | "spike" | "sustain" | "release";

function endFrame(mode: Scenario, drop: number) {
  const last = normal.length - 1;
  if (mode !== "release") return last;
  return Math.max(last, drop + windowSize + 1) + windowSize;
}

export function illustration(mode: Scenario, drop = releaseAt) {
  const prices = [...priorWindow];
  let confirmed = prices.at(-1)!;
  let pending = confirmed;
  return Array.from({ length: endFrame(mode, drop) + 1 }, (_, i) => {
    const base = normal[Math.min(i, normal.length - 1)];
    const spike = mode === "example" && i === 12 || mode === "spike" && i === 22;
    const held = i >= start && mode !== "spike" && (mode === "sustain" || i < drop);
    const spot = spike ? 1.49 : held ? raised[i - start] : base;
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

const captions: Record<Scenario, string> = {
  example: "One spike is ignored. A lasting move reaches Dwelt gradually.",
  spike: "A single spike leaves the confirmed price unchanged.",
  sustain: "A lasting move reaches Dwelt gradually.",
  release: "Pool released. Dwelt settles gradually.",
};

export function HoldSim() {
  const [mode, setMode] = useState<Scenario>("example");
  const [drop, setDrop] = useState(releaseAt);
  const [frame, setFrame] = useState(endFrame("example", releaseAt));
  const [hover, setHover] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [width, setWidth] = useState(880);
  const plot = useRef<HTMLDivElement>(null);
  const clipId = useId();
  const points = useMemo(() => illustration(mode, drop), [mode, drop]);
  const last = points.length - 1;
  const index = Math.min(hover ?? last, Math.floor(frame));
  const point = points[index];
  const spike = points.findIndex(entry => entry.spike);
  const compact = width < 600;
  const height = compact ? 222 : 268;
  const right = width - 46;
  const bottom = height - 32;
  const x = (i: number) => 7 + (right - 7) * i / last;
  const y = (n: number) => bottom - (n - 1.1) / .4 * (bottom - 34);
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
    setMode(next);
    setDrop(dropAt);
    const end = endFrame(next, dropAt);
    setFrame(reduced ? end : from);
    setPlaying(!reduced && from < end);
  }

  function release() {
    run("release", frame, Math.floor(frame) + 1);
  }

  function seek(to: number) {
    setPlaying(false);
    setHover(undefined);
    setFrame(Math.max(0, Math.min(last, to)));
  }

  function position(clientX: number) {
    const px = clientX - plot.current!.getBoundingClientRect().left;
    return Math.max(0, Math.min(last, Math.round((px - x(0)) / (right - x(0)) * last)));
  }

  const line = (key: typeof tracks[number]["key"]) => points.map((sample, i) => {
    const coords = x(i) + " " + y(sample[key]);
    return i === 0 ? "M" + coords : key === "confirmed" ? "H" + x(i) + "V" + y(sample[key]) : "L" + coords;
  }).join("");

  return <div className="sim">
    <div className="sim-head">
      <dl>
        {tracks.map(({ key, name, color }) => <div key={key}>
          <dt><i style={{ background: color }} />{name}</dt>
          <dd>{point[key].toFixed(4)} <span>ADA</span></dd>
        </div>)}
      </dl>
      <div className="sim-controls">
        <span>Illustration · {point.minute} min</span>
        <button type="button" aria-label={playing ? "Pause illustration" : frame === last ? "Replay illustration" : "Play illustration"}
          title={playing ? "Pause" : frame === last ? "Replay" : "Play"}
          onClick={() => {
            if (frame === last) setFrame(0);
            setPlaying(!playing);
          }}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d={playing ? "M7 5v10M13 5v10" : "m7 4 9 6-9 6z"} /></svg>
        </button>
        <button type="button" aria-label="Reset illustration" title="Reset"
          onClick={() => run("example", endFrame("example", releaseAt))}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 8a6 6 0 1 1 .5 5M4 3v5h5" /></svg>
        </button>
      </div>
    </div>
    <div className="sim-plot" ref={plot} role="slider" aria-label="Illustrative price history" tabIndex={0}
      aria-valuemin={0} aria-valuemax={last * minutes} aria-valuenow={point.minute}
      aria-valuetext={point.minute + " minutes, " + reading + " ADA"}
      onPointerDown={event => {
        if (event.isPrimary && event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.isPrimary) return;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) seek(position(event.clientX));
        else if (event.pointerType !== "touch") setHover(position(event.clientX));
      }}
      onPointerUp={event => {
        if (event.isPrimary && event.button === 0) seek(position(event.clientX));
      }}
      onPointerCancel={() => setHover(undefined)} onPointerLeave={() => setHover(undefined)} onBlur={() => setHover(undefined)}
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
        {points.filter((_, i) => i % (compact ? 10 : 5) === 0).map(({minute}) =>
          <text key={minute} x={x(minute / minutes)} y={height - 6} textAnchor={!minute ? "start" : "middle"}>{minute}m</text>)}
        <g clipPath={`url(#${clipId})`}>
          <path d={line("twap") + `V${bottom}H7Z`} fill="url(#twap-wash)" />
          {tracks.map(({key, color}) => <path key={key} stroke={color} d={line(key)} strokeLinejoin="round"
            fill="none" strokeWidth={key === "twap" ? 2.8 : 1.65} opacity={key === "twap" ? 1 : .86} />)}
        </g>
        {spike >= 0 && frame >= spike + 1 && <g>
          <circle cx={x(spike)} cy={y(points[spike].spot)} r="4" stroke="#ffb08b" strokeWidth="1.7" fill="#101617" />
          <text x={x(spike)} y="18" textAnchor="middle" className="spike-label">Ignored</text>
        </g>}
        {index < last && <path d={`M${x(index)} 28V${bottom}`} stroke="#859897" strokeDasharray="3 5" />}
        {tracks.map(({key,color}) => <circle key={key} cx={x(index)} cy={y(point[key])} r={key === "twap" ? 4.5 : 3.5} fill={color} stroke="#101617" strokeWidth="1.5" />)}
      </svg>
    </div>
    <div className="sim-foot">
      <div className="sim-options">
        <button type="button" aria-pressed={mode === "spike"} onClick={() => run("spike", 18)}>Spike the price</button>
        <button type="button" onClick={() => mode === "sustain" ? release() : run("sustain", 17)}>
          {mode === "sustain" ? "Release the pool" : "Sustain the move"}
        </button>
      </div>
      <p aria-live="polite">{captions[mode]}</p>
    </div>
  </div>;
}
