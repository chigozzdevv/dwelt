import { useEffect, useRef, useState } from "react";

const BASE = 1.2;
const DEPTH = 500_000;
const OBSERVE_MS = 1_000;
const FRAME_MS = 20;
const MINUTES_PER_SAMPLE = 2;
const WINDOW_MS = 30 / MINUTES_PER_SAMPLE * OBSERVE_MS;
const VISIBLE_MS = 40_000;
const CLAMP = 0.005 * MINUTES_PER_SAMPLE;
const PUSH = 1.32;
const MINT = "#74e0bb";
const CORAL = "#ffb08b";

type SampleState = "steady" | "waiting" | "ignored" | "confirmed";
type Point = { at: number; spot: number; price: number; twap: number };
type Observation = { at: number; spot: number; price: number; state: SampleState };

function createSim() {
  return {
    now: 0, nextObservation: OBSERVE_MS, price: BASE, pending: BASE, factor: 1, lastMotionAt: 0,
    pushFrom: Infinity, pushUntil: 0, sustained: false, paused: false,
    observations: [{ at: 0, spot: BASE, price: BASE, state: "steady" }] as Observation[], trail: [] as Point[],
  };
}
type Sim = ReturnType<typeof createSim>;

function twap(sim: Sim) {
  const start = Math.max(0, sim.now - WINDOW_MS);
  let cumulative = 0;
  for (let i = 0; i < sim.observations.length; i++) {
    const observation = sim.observations[i];
    const from = Math.max(start, observation.at);
    const until = Math.min(sim.now, sim.observations[i + 1]?.at ?? sim.now);
    if (until > from) cumulative += observation.price * (until - from);
  }
  return sim.now > start ? cumulative / (sim.now - start) : BASE;
}

function step(sim: Sim) {
  sim.now += FRAME_MS;
  const pushed = sim.now >= sim.pushFrom && (sim.sustained || sim.now < sim.pushUntil);
  sim.factor += ((pushed ? PUSH : 1) - sim.factor) * 0.24;
  if (!pushed && sim.factor - 1 < 0.00001) sim.factor = 1;
  const spot = BASE * sim.factor;
  if (sim.now >= sim.nextObservation) {
    const low = Math.min(sim.pending, spot);
    const high = Math.max(sim.pending, spot);
    const target = Math.max(low, Math.min(high, sim.price));
    const moved = Math.abs(target - sim.price) > 1e-8;
    const previous = sim.observations.at(-1);
    if (previous?.state === "waiting") previous.state = moved ? "confirmed" : "ignored";
    const state: SampleState = moved ? "confirmed" : Math.abs(spot - sim.price) > 1e-8 ? "waiting" : "steady";
    sim.price = Math.max(sim.price * (1 - CLAMP), Math.min(sim.price * (1 + CLAMP), target));
    sim.pending = spot;
    sim.observations.push({ at: sim.nextObservation, spot, price: sim.price, state });
    sim.nextObservation += OBSERVE_MS;
    if (sim.observations.length > 60) sim.observations.shift();
  }
  const average = twap(sim);
  if (Math.abs(spot - BASE) > 1e-8 || Math.abs(average - BASE) > 1e-8) sim.lastMotionAt = sim.now;
  sim.trail.push({ at: sim.now, spot, price: sim.price, twap: average });
  if (sim.trail.length > (VISIBLE_MS + 2_000) / FRAME_MS) sim.trail.shift();
}

function advance(sim: Sim, duration: number) {
  for (let elapsed = 0; elapsed < duration; elapsed += FRAME_MS) step(sim);
}

function spike(sim: Sim) {
  const soon = sim.nextObservation - sim.now < 300;
  sim.pushFrom = soon ? sim.nextObservation + FRAME_MS : sim.now;
  sim.pushUntil = sim.nextObservation + (soon ? OBSERVE_MS : 0) + 180;
}

function seeded(withExample = true) {
  const sim = createSim();
  if (!withExample) {
    advance(sim, VISIBLE_MS);
    return sim;
  }
  advance(sim, 16_000);
  spike(sim);
  advance(sim, 4_000);
  sim.pushFrom = sim.now;
  sim.sustained = true;
  advance(sim, 15_000);
  sim.sustained = false;
  sim.pushUntil = sim.now;
  advance(sim, 14_000);
  sim.paused = true;
  return sim;
}

function reading(sim: Sim) {
  const spot = BASE * sim.factor;
  const ratio = Math.sqrt(spot / BASE);
  return { spot, price: sim.price, twap: twap(sim), sustained: sim.sustained, paused: sim.paused,
    spikeIgnored: sim.observations.some(sample => sample.state === "ignored"),
    ada: DEPTH * ratio, token: DEPTH / BASE / ratio, log: sim.observations.slice(-4).reverse().map(sample => ({ ...sample })) };
}

function draw(ctx: CanvasRenderingContext2D, sim: Sim, width: number, height: number, lead = 0) {
  if (width < 1 || height < 1) return;
  const left = 20;
  const right = width - 53;
  const top = 59;
  const bottom = height - 29;
  const now = sim.now + lead;
  const x = (at: number) => right - (now - at) / VISIBLE_MS * (right - left);
  const y = (value: number) => top + (1.66 - value) / 0.52 * (bottom - top);
  ctx.clearRect(0, 0, width, height);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.font = "450 11px 'Geist Mono', ui-monospace, monospace";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const value of [1.2, 1.35, 1.5, 1.65]) {
    ctx.strokeStyle = "rgba(255,255,255,.065)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, y(value)); ctx.lineTo(right, y(value)); ctx.stroke();
    ctx.fillStyle = "#8e9c9d";
    ctx.fillText(value.toFixed(2), right + 12, y(value));
  }
  ctx.save();
  ctx.beginPath(); ctx.rect(left, top - 16, right - left, bottom - top + 32); ctx.clip();
  const trace = (field: "spot" | "price" | "twap") => {
    ctx.beginPath();
    sim.trail.forEach((point, i) => {
      if (i) ctx.lineTo(x(point.at), y(point[field]));
      else ctx.moveTo(x(point.at), y(point[field]));
    });
    const head = field === "spot" ? BASE * sim.factor : field === "price" ? sim.price : twap(sim);
    ctx.lineTo(right, y(head));
  };
  trace("price");
  ctx.lineTo(right, bottom); ctx.lineTo(x(sim.trail[0]?.at ?? sim.now), bottom); ctx.closePath();
  const wash = ctx.createLinearGradient(0, top, 0, bottom);
  wash.addColorStop(0, "rgba(103,216,170,.13)"); wash.addColorStop(1, "rgba(103,216,170,0)");
  ctx.fillStyle = wash; ctx.fill();
  trace("spot"); ctx.strokeStyle = CORAL; ctx.lineWidth = 1.65; ctx.stroke();
  trace("twap"); ctx.strokeStyle = "#92b7fa"; ctx.lineWidth = 1.7;
  ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
  trace("price"); ctx.strokeStyle = MINT; ctx.lineWidth = 2.4;
  ctx.shadowColor = "rgba(103,216,170,.28)"; ctx.shadowBlur = 9; ctx.stroke(); ctx.shadowBlur = 0;
  ctx.textAlign = "center";
  for (const sample of sim.observations) {
    const px = x(sample.at);
    ctx.fillStyle = "rgba(207,230,228,.34)";
    ctx.fillRect(Math.round(px), bottom + 10, 1, sample.at % 5000 === 0 ? 8 : 4);
    if (sample.state === "steady") continue;
    const color = sample.state === "waiting" ? "#c9ced6" : CORAL;
    ctx.beginPath(); ctx.arc(px, y(sample.spot), sample.state === "ignored" ? 4 : 2.6, 0, Math.PI * 2);
    ctx.fillStyle = sample.state === "confirmed" ? CORAL : "#111318"; ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.stroke();
    if (sample.state === "ignored") {
      if (px >= left && px <= right) {
        ctx.fillStyle = color;
        ctx.fillText("ignored", Math.min(right - 25, Math.max(left + 25, px)), y(sample.spot) - 17);
      }
    }
  }
  ctx.restore();
  for (const [value, color] of [[BASE * sim.factor, CORAL], [sim.price, MINT]] as const) {
    ctx.beginPath(); ctx.arc(right, y(value), 7, 0, Math.PI * 2); ctx.fillStyle = color + "26"; ctx.fill();
    ctx.beginPath(); ctx.arc(right, y(value), 3, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
  }
}

function ToolIcon({ name }: { name: "pause" | "play" | "reset" }) {
  return <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "pause" ? <path d="M7 5v10M13 5v10" /> : name === "play" ? <path d="m7 4 9 6-9 6z" />
      : <path d="M4 8a6 6 0 1 1 .5 5M4 3v5h5" />}
  </svg>;
}

export function HoldSim() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [sim] = useState(seeded);
  const [view, setView] = useState(() => reading(sim));
  const [mode, setMode] = useState<"example" | "spike" | "sustain" | "release">("example");
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const update = useRef<() => void>(() => {});

  useEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext("2d");
    if (!element || !ctx) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    let frame = 0;
    let last = 0;
    let carry = 0;
    let shown = 0;
    let onScreen = true;
    const drawNow = () => draw(ctx, sim, width, height, carry);
    const canRun = () => onScreen && !document.hidden && !sim.paused && !motion.matches &&
      (sim.sustained || sim.now < sim.pushUntil || sim.now - sim.lastMotionAt < 8_000);
    const tick = (time: number) => {
      frame = 0;
      if (!canRun()) {
        if (!sim.paused && sim.now - sim.lastMotionAt >= 8_000) {
          sim.paused = true;
          setView(reading(sim));
        }
        return;
      }
      carry += Math.min(time - last, 100);
      last = time;
      while (carry >= FRAME_MS) {
        step(sim);
        carry -= FRAME_MS;
      }
      drawNow();
      if (time - shown >= 120) {
        shown = time;
        setView(reading(sim));
      }
      frame = requestAnimationFrame(tick);
    };
    const schedule = () => {
      if (canRun() && !frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      } else if (!canRun() && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const refresh = () => {
      carry = 0;
      drawNow();
      setView(reading(sim));
      schedule();
    };
    update.current = refresh;
    const fit = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      ({ width, height } = element.getBoundingClientRect());
      element.width = Math.round(width * ratio);
      element.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      drawNow();
    };
    const sizes = new ResizeObserver(fit);
    sizes.observe(element);
    const sight = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      schedule();
    });
    sight.observe(element);
    const changeMotion = () => {
      setReduced(motion.matches);
      refresh();
    };
    motion.addEventListener("change", changeMotion);
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      update.current = () => {};
      cancelAnimationFrame(frame);
      sizes.disconnect();
      sight.disconnect();
      motion.removeEventListener("change", changeMotion);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [sim]);

  const reset = () => {
    Object.assign(sim, seeded());
    setMode("example");
    update.current();
  };
  const single = () => {
    Object.assign(sim, seeded(false));
    spike(sim);
    if (reduced) advance(sim, 3_000);
    setMode("spike");
    update.current();
  };
  const sustain = () => {
    if (!sim.sustained) {
      Object.assign(sim, seeded(false));
      sim.pushFrom = sim.now;
      sim.sustained = true;
      if (reduced) advance(sim, 10_000);
      setMode("sustain");
    } else {
      sim.sustained = false;
      sim.pushUntil = sim.now;
      sim.paused = false;
      if (reduced) advance(sim, 16_000);
      setMode("release");
    }
    update.current();
  };
  const pause = () => {
    sim.paused = !sim.paused;
    if (!sim.paused) sim.lastMotionAt = sim.now;
    update.current();
  };

  const messages = {
    example: "Push the pool price.",
    spike: view.spikeIgnored ? "One spike ignored. Dwelt holds its price." : "One spike. Dwelt waits for confirmation.",
    sustain: "A lasting move reaches Dwelt gradually.",
    release: "Pool released. Dwelt settles gradually.",
  };
  const gap = (view.spot / view.price - 1) * 100;
  const whole = (value: number) => Math.round(value).toLocaleString("en-US");
  return <div className="sim">
    <div className="console">
      <div className="console-bar">
        <span className="pair"><span className="coins" aria-hidden="true"><i /><i /></span>Pool → Dwelt</span>
        <span className="sim-mode">Illustration · accelerated time</span>
        <span className="sim-tools">
          <button className="sim-icon" type="button" aria-label={view.paused ? "Play illustration" : "Pause illustration"}
            title={reduced ? "Animation is off for reduced motion" : view.paused ? "Play" : "Pause"} disabled={reduced}
            onClick={pause}><ToolIcon name={view.paused ? "play" : "pause"} /></button>
          <button className="sim-icon" type="button" aria-label="Reset illustration" title="Reset" onClick={reset}><ToolIcon name="reset" /></button>
        </span>
      </div>
      <div className="console-body">
        <section className="pane" aria-label="Illustrative DEX pool">
          <h2>DEX pool</h2>
          <div className="liquidity" aria-hidden="true">
            <span style={{ width: Math.round(100 * view.ada / (view.ada + BASE * view.token)) + "%" }} />
          </div>
          <dl className="rows">
            <div><dt>ADA reserve</dt><dd>{whole(view.ada)}</dd></div>
            <div><dt>Token reserve</dt><dd>{whole(view.token)}</dd></div>
            <div><dt>Spot price</dt><dd className={view.spot > BASE * 1.03 ? "hot" : undefined}>{view.spot.toFixed(4)} ADA</dd></div>
          </dl>
          <div className="attack">
            <button className="push" type="button" onClick={single}>
              <svg width="21" height="16" viewBox="0 0 21 16" aria-hidden="true"><path d="M1 13h5l3-11 3 11h8" /></svg>Spike the price
            </button>
            <button className={`sim-action${view.sustained ? " is-active" : ""}`} type="button" aria-pressed={view.sustained}
              onClick={sustain}><svg width="21" height="16" viewBox="0 0 21 16" aria-hidden="true">
                <path d={view.sustained ? "M1 3h8l3 10h8" : "M1 13h6l3-10h10"} /></svg>{view.sustained ? "Release the pool" : "Sustain the move"}</button>
          </div>
          <p className="sim-status" aria-live="polite">{messages[mode]}</p>
        </section>
        <div className="plot">
          <div className="legend"><span className="key">Pool spot</span><span className="key key-dwelt">Dwelt</span><span className="key key-twap">TWAP</span></div>
          <canvas ref={canvas} role="img" aria-label="Illustrative pool spot, confirmed Dwelt price and time-weighted average. One sampled spike is ignored. A sustained move reaches the feed gradually." />
        </div>
        <section className="pane" aria-label="Illustrative Dwelt feed">
          <h2>Dwelt feed</h2>
          <p className="figure">{view.price.toFixed(4)}<small>ADA</small></p>
          <dl className="rows">
            <div><dt>TWAP</dt><dd>{view.twap.toFixed(4)}</dd></div>
            <div><dt>Gap to spot</dt><dd className={Math.abs(gap) > 2 ? "hot" : undefined}>{gap > 0 ? "+" : ""}{gap.toFixed(1)}%</dd></div>
          </dl>
          <ol className="log" aria-label="Illustrative observations">
            {view.log.map(sample => <li className={sample.state} key={sample.at}>
              <span>{sample.at / OBSERVE_MS * MINUTES_PER_SAMPLE}m</span><span>{sample.spot.toFixed(4)}</span><span>{sample.state}</span>
            </li>)}
          </ol>
        </section>
      </div>
    </div>
  </div>;
}
