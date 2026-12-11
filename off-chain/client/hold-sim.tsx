import { useEffect, useRef, useState, type KeyboardEvent } from "react";

const BASE = 1.2;
const DEPTH = 500_000;
const OBSERVE_MS = 1000;
const FRAME_MS = 40;
const STEP = 0.02;
const PUSH = 1.32;
const VISIBLE = 40;
const TWAP_SAMPLES = 15;
const LOW = 1.11;
const HIGH = 1.76;
const MINT = "#67d8aa";
const CORAL = "#eb7686";

type SampleState = "steady" | "waiting" | "ignored" | "confirmed";
type Sample = { id: number; at: number; spot: number; price: number; state: SampleState };
type Point = { at: number; spot: number; price: number };

function createSim() {
  return {
    now: 0, nextObservation: OBSERVE_MS, idle: 0, auto: false, truth: BASE, factor: 1, holdFrom: 0, holdUntil: 0, holding: false,
    price: BASE, pending: BASE, shown: BASE, side: 0, cost: 0, count: 1240,
    samples: [] as Sample[], trail: [] as Point[],
  };
}
type Sim = ReturnType<typeof createSim>;

// A push starts with enough time to build before the next observation, and a
// tap ends right after it, so a spike lands in exactly one sample.
function spike(sim: Sim) {
  const soon = sim.nextObservation - sim.now < 280;
  sim.holdFrom = soon ? sim.nextObservation + FRAME_MS : sim.now;
  sim.holdUntil = sim.nextObservation + (soon ? OBSERVE_MS : 0) + 160;
}

// The feed's rule: the median of the confirmed price and the last two samples,
// moved by at most STEP per observation.
function observe(sim: Sim, spot: number) {
  const before = sim.price;
  const low = Math.min(sim.pending, spot);
  const high = Math.max(sim.pending, spot);
  const target = Math.max(low, Math.min(high, before));
  sim.price = Math.max(before * (1 - STEP), Math.min(before * (1 + STEP), target));
  sim.pending = spot;
  sim.nextObservation += OBSERVE_MS;

  // A sample only moves the price when the one before it sat on the same side.
  const last = sim.samples.at(-1);
  const side = Math.abs(spot / before - 1) < 0.02 ? 0 : Math.sign(spot - before);
  const repeated = side !== 0 && side === sim.side;
  if (!repeated && last?.state === "waiting") last.state = "ignored";
  sim.side = side;
  if (sim.factor > 1.03) sim.cost += (DEPTH * (Math.sqrt(sim.factor) - 1) ** 2) / Math.sqrt(sim.factor);
  sim.samples.push({ id: ++sim.count, at: sim.now, spot, price: sim.price, state: side === 0 ? "steady" : repeated ? "confirmed" : "waiting" });
  if (sim.samples.length > VISIBLE + 4) sim.samples.shift();
}

function step(sim: Sim) {
  sim.now += FRAME_MS;
  sim.idle += FRAME_MS;
  if (sim.auto && sim.idle >= 7000) {
    const clock = (sim.idle - 7000) % 26_000;
    const at = (ms: number) => clock >= ms && clock < ms + FRAME_MS;
    if (at(2000)) spike(sim);
    if (at(9000)) {
      spike(sim);
      sim.holding = true;
    }
    if (at(19_000)) sim.holding = false;
  }
  const pushed = sim.now >= sim.holdFrom && (sim.holding || sim.now < sim.holdUntil);
  sim.factor += ((pushed ? PUSH : 1) - sim.factor) * 0.4;
  sim.truth += (BASE - sim.truth) * 0.012 + (Math.random() - 0.5) * 0.0026;
  const spot = sim.truth * sim.factor;
  if (sim.now >= sim.nextObservation) observe(sim, spot);
  sim.shown += (sim.price - sim.shown) * 0.06;
  sim.trail.push({ at: sim.now, spot, price: sim.shown });
  if (sim.trail.length > ((VISIBLE + 2) * OBSERVE_MS) / FRAME_MS) sim.trail.shift();
}

function seeded() {
  const sim = createSim();
  for (let elapsed = 0; elapsed < VISIBLE * OBSERVE_MS; elapsed += FRAME_MS) {
    if (elapsed === 14 * OBSERVE_MS) spike(sim);
    step(sim);
  }
  sim.cost = 0;
  sim.auto = true;
  sim.idle = 7000;
  return sim;
}

function readout(sim: Sim) {
  const spot = sim.truth * sim.factor;
  const recent = sim.samples.slice(-TWAP_SAMPLES);
  const ratio = Math.sqrt(spot / BASE);
  return {
    spot, price: sim.price, cost: sim.cost, pushed: sim.factor > 1.03,
    twap: recent.reduce((sum, sample) => sum + sample.price, 0) / recent.length,
    ada: DEPTH * ratio, token: DEPTH / BASE / ratio,
    log: sim.samples.slice(-4).reverse().map((sample) => ({ ...sample })),
  };
}

function draw(ctx: CanvasRenderingContext2D, sim: Sim, width: number, height: number, lead: number) {
  const left = 16;
  const right = width - 62;
  const top = 46;
  const bottom = height - 34;
  const now = sim.now + lead;
  const x = (at: number) => right - ((now - at) / OBSERVE_MS) * ((right - left) / VISIBLE);
  const y = (value: number) => top + ((HIGH - value) / (HIGH - LOW)) * (bottom - top);
  const spot = sim.truth * sim.factor;

  ctx.clearRect(0, 0, width, height);
  ctx.font = "500 10px 'Geist Mono', ui-monospace, monospace";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  ctx.textAlign = "left";
  for (const level of [1.2, 1.35, 1.5, 1.65]) {
    ctx.fillStyle = "rgba(255,255,255,.06)";
    ctx.fillRect(left, Math.round(y(level)), right - left, 1);
    ctx.fillStyle = "rgba(255,255,255,.3)";
    ctx.fillText(level.toFixed(2), right + 12, y(level));
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(left, 0, right - left, height);
  ctx.clip();

  const trace = (pick: (point: Point) => number, head: number) => {
    ctx.beginPath();
    sim.trail.forEach((point, i) => (i ? ctx.lineTo(x(point.at), y(pick(point))) : ctx.moveTo(x(point.at), y(pick(point)))));
    ctx.lineTo(right, y(head));
  };

  trace((point) => point.price, sim.shown);
  ctx.lineTo(right, bottom);
  ctx.lineTo(x(sim.trail[0].at), bottom);
  ctx.closePath();
  const wash = ctx.createLinearGradient(0, top, 0, bottom);
  wash.addColorStop(0, "rgba(103,216,170,.17)");
  wash.addColorStop(1, "rgba(103,216,170,0)");
  ctx.fillStyle = wash;
  ctx.fill();

  trace((point) => point.spot, spot);
  ctx.strokeStyle = CORAL;
  ctx.lineWidth = 1.4;
  ctx.stroke();

  trace((point) => point.price, sim.shown);
  ctx.strokeStyle = MINT;
  ctx.lineWidth = 2.6;
  ctx.shadowColor = "rgba(103,216,170,.45)";
  ctx.shadowBlur = 14;
  ctx.stroke();
  ctx.shadowBlur = 0;

  ctx.textAlign = "center";
  sim.samples.forEach((sample, i) => {
    const px = x(sample.at);
    ctx.fillStyle = "rgba(255,255,255,.22)";
    ctx.fillRect(Math.round(px), bottom + 10, 1, 5);
    if (sample.state === "steady") return;
    const py = y(sample.spot);
    const tone = sample.state === "confirmed" ? MINT : sample.state === "ignored" ? CORAL : "rgba(255,255,255,.75)";
    ctx.beginPath();
    ctx.arc(px, py, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = sample.state === "confirmed" ? MINT : "#111318";
    ctx.fill();
    ctx.strokeStyle = tone;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    const first = sample.state === "confirmed" && sim.samples[i - 1]?.state === "waiting";
    if (sample.state === "ignored" || first) {
      ctx.fillStyle = tone;
      ctx.fillText(sample.state, px, py - 15);
    }
  });
  ctx.restore();

  const priceY = y(sim.shown);
  let spotY = y(spot);
  if (Math.abs(spotY - priceY) < 21) spotY = priceY + (spotY <= priceY ? -21 : 21);
  const tag = (value: number, at: number, fill: string, ink: string) => {
    ctx.beginPath();
    ctx.roundRect(right + 8, at - 9, 48, 18, 4);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.fillStyle = ink;
    ctx.fillText(value.toFixed(3), right + 32, at + 0.5);
  };
  tag(spot, spotY, "#3b2227", CORAL);
  tag(sim.shown, priceY, MINT, "#07110c");

  ctx.beginPath();
  ctx.arc(right, y(spot), 2.5, 0, Math.PI * 2);
  ctx.fillStyle = CORAL;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(right, priceY, 8, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(103,216,170,.22)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(right, priceY, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = MINT;
  ctx.fill();
}

const whole = (value: number) => Math.round(value).toLocaleString("en-US");
const isPress = (event: KeyboardEvent) => event.key === " " || event.key === "Enter";

export function HoldSim() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [sim] = useState(seeded);
  const [view, setView] = useState(() => readout(sim));

  useEffect(() => {
    const element = canvas.current!;
    const ctx = element.getContext("2d")!;
    let width = 0;
    let height = 0;
    let frame = 0;
    let last = performance.now();
    let carry = 0;
    let shown = 0;
    let onScreen = true;

    const fit = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      ({ width, height } = element.getBoundingClientRect());
      element.width = Math.round(width * ratio);
      element.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      draw(ctx, sim, width, height, carry);
    };
    const sizes = new ResizeObserver(fit);
    sizes.observe(element);
    const sight = new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; });
    sight.observe(element);

    const tick = (time: number) => {
      frame = requestAnimationFrame(tick);
      const elapsed = Math.min(time - last, 120);
      last = time;
      if (!onScreen) return;
      carry += elapsed;
      while (carry >= FRAME_MS) {
        step(sim);
        carry -= FRAME_MS;
      }
      draw(ctx, sim, width, height, carry);
      if (time - shown >= 120) {
        shown = time;
        setView(readout(sim));
      }
    };
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      sight.disconnect();
    };
  }, [sim]);

  const press = () => {
    sim.idle = 0;
    sim.holding = true;
    spike(sim);
  };
  const release = () => {
    sim.idle = 0;
    sim.holding = false;
  };
  const gap = (view.spot / view.price - 1) * 100;

  return <div className="sim rise rise-3">
    <div className="console">
      <div className="console-bar">
        <span className="pair"><span className="coins"><i /><i /></span>tDWLT / ADA</span>
        <span className="live"><i />Simulation</span>
      </div>
      <div className="console-body">
        <section className="pane" aria-label="Pool">
          <p className="eyebrow">Pool</p>
          <dl className="rows">
            <div><dt>ADA reserve</dt><dd>{whole(view.ada)}</dd></div>
            <div><dt>tDWLT reserve</dt><dd>{whole(view.token)}</dd></div>
            <div><dt>Spot price</dt><dd className={view.pushed ? "hot" : undefined}>{view.spot.toFixed(4)}</dd></div>
          </dl>
          <div className="attack">
            <button className={view.pushed ? "push active" : "push"} type="button"
              onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); press(); }}
              onPointerUp={release} onPointerCancel={release}
              onKeyDown={(event) => { if (isPress(event) && !event.repeat) press(); }}
              onKeyUp={(event) => { if (isPress(event)) release(); }}>
              Push the price
            </button>
            <p className="hint">Tap for a spike. Hold to keep pushing.</p>
          </div>
          <dl className="rows foot-row">
            <div><dt>Est. attacker loss</dt><dd>{whole(view.cost)} ADA</dd></div>
          </dl>
        </section>

        <div className="plot">
          <div className="legend"><span className="key key-spot">Pool spot</span><span className="key key-dwelt">Dwelt</span></div>
          <canvas ref={canvas} role="img"
            aria-label="A live simulation. The pool's spot price can be pushed. Dwelt ignores a one-sample spike and follows a move that stays, at a limited speed." />
        </div>

        <section className="pane" aria-label="Dwelt feed">
          <p className="eyebrow">Dwelt feed</p>
          <p className="figure">{view.price.toFixed(4)}<small>ADA</small></p>
          <dl className="rows">
            <div><dt>TWAP, 30 min</dt><dd>{view.twap.toFixed(4)}</dd></div>
            <div><dt>Gap to spot</dt><dd className={Math.abs(gap) > 2 ? "hot" : undefined}>{gap > 0 ? "+" : ""}{gap.toFixed(1)}%</dd></div>
          </dl>
          <ol className="log" aria-label="Recent observations">
            {view.log.map((sample) => <li key={sample.id} className={sample.state}>
              <span>#{sample.id}</span><span>{sample.spot.toFixed(4)}</span><span>{sample.state}</span>
            </li>)}
          </ol>
        </section>
      </div>
    </div>
  </div>;
}
