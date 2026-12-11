import { useEffect, useRef, useState } from "react";

const BASE = 1.2;
const OBSERVE_MS = 1_000;
const FRAME_MS = 20;
const WINDOW_MS = 15_000;
const VISIBLE_MS = 40_000;
const CLAMP = 0.01;
const PUSH = 1.32;
const MINT = "#67d8aa";
const CORAL = "#eb7686";

type Point = { at: number; spot: number; twap: number };
type Observation = { at: number; price: number };

function createSim() {
  return {
    now: 0, nextObservation: OBSERVE_MS, price: BASE, pending: BASE, factor: 1, lastMotionAt: 0,
    pushFrom: Infinity, pushUntil: 0, sustained: false, paused: false,
    observations: [{ at: 0, price: BASE }] as Observation[], trail: [] as Point[],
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
    sim.price = Math.max(sim.price * (1 - CLAMP), Math.min(sim.price * (1 + CLAMP), target));
    sim.pending = spot;
    sim.observations.push({ at: sim.nextObservation, price: sim.price });
    sim.nextObservation += OBSERVE_MS;
    if (sim.observations.length > 60) sim.observations.shift();
  }
  const average = twap(sim);
  if (Math.abs(spot - BASE) > 1e-8 || Math.abs(average - BASE) > 1e-8) sim.lastMotionAt = sim.now;
  sim.trail.push({ at: sim.now, spot, twap: average });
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
  advance(sim, 8_000);
  spike(sim);
  advance(sim, 8_000);
  sim.pushFrom = sim.now;
  sim.sustained = true;
  advance(sim, 9_000);
  sim.sustained = false;
  sim.pushUntil = sim.now;
  advance(sim, 25_000);
  return sim;
}

function reading(sim: Sim) {
  return { spot: BASE * sim.factor, twap: twap(sim), sustained: sim.sustained, paused: sim.paused };
}

function draw(ctx: CanvasRenderingContext2D, sim: Sim, width: number, height: number, lead = 0) {
  if (width < 1 || height < 1) return;
  const left = 20;
  const right = width - 20;
  const top = 20;
  const bottom = height - 20;
  const now = sim.now + lead;
  const x = (at: number) => right - (now - at) / VISIBLE_MS * (right - left);
  const y = (value: number) => top + (1.66 - value) / 0.52 * (bottom - top);
  ctx.clearRect(0, 0, width, height);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(255,255,255,.055)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const at = top + i / 4 * (bottom - top);
    ctx.moveTo(left, at);
    ctx.lineTo(right, at);
  }
  for (let i = 0; i < 7; i++) {
    const at = left + i / 6 * (right - left);
    ctx.moveTo(at, top);
    ctx.lineTo(at, bottom);
  }
  ctx.stroke();
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, right - left, bottom - top);
  ctx.clip();
  const trace = (field: "spot" | "twap") => {
    ctx.beginPath();
    sim.trail.forEach((point, i) => {
      if (i) ctx.lineTo(x(point.at), y(point[field]));
      else ctx.moveTo(x(point.at), y(point[field]));
    });
    ctx.lineTo(right, y(field === "spot" ? BASE * sim.factor : twap(sim)));
  };
  trace("twap");
  ctx.lineTo(right, bottom);
  ctx.lineTo(x(sim.trail[0]?.at ?? sim.now), bottom);
  ctx.closePath();
  const wash = ctx.createLinearGradient(0, top, 0, bottom);
  wash.addColorStop(0, "rgba(103,216,170,.13)");
  wash.addColorStop(1, "rgba(103,216,170,0)");
  ctx.fillStyle = wash;
  ctx.fill();
  trace("spot");
  ctx.strokeStyle = CORAL;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  trace("twap");
  ctx.strokeStyle = MINT;
  ctx.lineWidth = 2.5;
  ctx.shadowColor = "rgba(103,216,170,.28)";
  ctx.shadowBlur = 9;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.restore();
  for (const [value, color] of [[BASE * sim.factor, CORAL], [twap(sim), MINT]] as const) {
    ctx.beginPath();
    ctx.arc(right, y(value), 3, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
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
  const [status, setStatus] = useState("Push the pool price.");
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
      (sim.sustained || sim.now < sim.pushUntil || sim.now - sim.lastMotionAt < VISIBLE_MS);
    const tick = (time: number) => {
      frame = 0;
      if (!canRun()) return;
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
    setStatus("Push the pool price.");
    update.current();
  };
  const single = () => {
    Object.assign(sim, seeded(false));
    spike(sim);
    if (reduced) advance(sim, 3_000);
    setStatus("One spike. Dwelt waits for confirmation.");
    update.current();
  };
  const sustain = () => {
    if (!sim.sustained) {
      Object.assign(sim, seeded(false));
      sim.pushFrom = sim.now;
      sim.sustained = true;
      if (reduced) advance(sim, 10_000);
      setStatus("A lasting move reaches Dwelt gradually.");
    } else {
      sim.sustained = false;
      sim.pushUntil = sim.now;
      sim.paused = false;
      if (reduced) advance(sim, 16_000);
      setStatus("Pool released. Dwelt settles gradually.");
    }
    update.current();
  };
  const pause = () => {
    sim.paused = !sim.paused;
    update.current();
  };

  return <div className="sim">
    <div className="sim-console">
      <div className="sim-head">
        <div className="sim-value spot"><span>Pool spot</span><strong>{view.spot.toFixed(4)}<small>ADA</small></strong></div>
        <div className="sim-value twap"><span>Dwelt TWAP</span><strong>{view.twap.toFixed(4)}<small>ADA</small></strong></div>
      </div>
      <div className="sim-plot">
        <canvas ref={canvas} role="img" aria-label="Illustrative pool spot and Dwelt average. A single spike is filtered; sustained moves reach the average gradually." />
      </div>
      <div className="sim-footer">
        <div className="sim-actions">
          <button className="sim-action" type="button" aria-label="Single spike" onClick={single}>Spike</button>
          <button className={`sim-action${view.sustained ? " is-active" : ""}`} type="button" aria-pressed={view.sustained}
            onClick={sustain}>Sustained move</button>
        </div>
        <div className="sim-tools">
          <button className="sim-icon" type="button" aria-label={view.paused ? "Play illustration" : "Pause illustration"}
            title={reduced ? "Animation is off for reduced motion" : view.paused ? "Play" : "Pause"} disabled={reduced}
            onClick={pause}><ToolIcon name={view.paused ? "play" : "pause"} /></button>
          <button className="sim-icon" type="button" aria-label="Reset illustration" title="Reset" onClick={reset}><ToolIcon name="reset" /></button>
        </div>
      </div>
    </div>
    <div className="sim-caption"><span>Illustration · accelerated time</span><p className="sim-status" aria-live="polite">{status}</p></div>
  </div>;
}
