import { Fragment, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { HoldSim } from "./hold-sim";
import { Brand, GitHub, Header } from "./header";
import { prefetchPrice } from "./native-feed";
import "./landing.css";

const icons = {
  exchange: <path d="M2 8l4-4m-4 4h19m1 8-4 4m4-4H3" />,
  key: <><circle cx="7.5" cy="11" r="4.5" /><path d="M12 11h9v4m-4-4v3" /></>,
  contract: <path d="M4 6a3 3 0 0 1 3-3h8l5 5v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3zM14 3v6h6m-10 3-2 2 2 2m4-4 2 2-2 2" />,
  pool: <><circle cx="8.5" cy="12" r="6.5" /><circle cx="15.5" cy="12" r="6.5" /></>,
  validator: <><path d="M12 3.5l7 3v5.2c0 4-2.9 7.3-7 8.8-4.1-1.5-7-4.8-7-8.8V6.5z" /><path d="M9 12l2.2 2.2 4-4.2" /></>,
};
type IconName = keyof typeof icons;

const facts = [
  ["2", "samples in a row before a price counts"],
  ["0.5%", "maximum move per minute after warmup"],
  ["50,000 ADA", "minimum quote reserve in the pool"],
  ["0", "authorized price signers"],
];

const lanes: { name: string; note: string; nodes: [IconName, string][] }[] = [
  { name: "Signed feed", note: "Price provenance depends on the reporter.",
    nodes: [["exchange", "Exchange"], ["key", "Signing key"], ["contract", "Contract"]] },
  { name: "Dwelt", note: "The feed validator checks the pool on chain.",
    nodes: [["pool", "DEX pool"], ["validator", "Feed validator"], ["contract", "Contract"]] },
];

function TimeAxis({ step }: { step: number }) {
  return <g>
    <path className="guide" d="M20 164H340" />
    {Array.from({ length: 320 / step + 1 }, (_, i) => <g key={i} transform={`translate(${20 + step * i} 164)`}>
      <path className="guide" d="M0 0v5" />
      <text y="24">{i * 3}m</text>
    </g>)}
  </g>;
}

const guards = [
  {
    title: "Twice in a row",
    text: "An isolated outlier against a stable history is filtered.",
    description: "A spike at minute 3 is ignored. Higher samples at minutes 15 and 18 confirm a price move at minute 18.",
    art: <>
      <TimeAxis step={40} />
      <path className="guide dash" d="M20 48H340M20 90H340M20 138H340" />
      <path className="spot dash" d="M20 138H60V48H100V138H220V90H340" />
      <path className="confirmed draw" pathLength={1} d="M20 138H260V90H340" />
      {[20,100,140,180].map(cx => <circle className="sample" key={cx} cx={cx} cy="138" r="3.2" />)}
      <circle className="sample" cx="60" cy="48" r="4" />
      <circle className="sample" cx="220" cy="90" r="4" />
      <circle className="accepted" cx="260" cy="90" r="4.5" />
      <text className="pool" x="60" y="29">Ignored</text>
      <text className="pool" x="220" y="73">1</text>
      <text className="result" x="260" y="73">2</text>
      <text className="result" x="302" y="113">Confirmed</text>
    </>,
  },
  {
    title: "Speed limit",
    text: "After warmup, the price moves at most 0.5% a minute.",
    description: "A sustained pool jump at minute 3 causes the first capped move at minute 6. Each 3-minute step is limited to 1.5%.",
    art: <>
      <TimeAxis step={40} />
      <path className="guide dash" d="M20 48H340M20 78H340M20 108H188M20 138H340" />
      <path className="spot dash" d="M20 138H60V48H340" />
      <path className="confirmed draw" pathLength={1} d="M20 138H100V120H140V102H180V84H220V66H260V48H340" />
      {[120,102,84,66,48].map((cy, i) => <circle key={cy} className="accepted" cx={100 + 40 * i} cy={cy} r="3" />)}
      <text className="pool" x="88" y="29">Pool spot</text>
      <text className="result" x="269" y="114">Confirmed</text>
      <text x="269" y="132">≤ 1.5% per step</text>
    </>,
  },
  {
    title: "Depth check",
    text: "Pools that are too thin are refused.",
    description: "The pool needs at least 50,000 ADA in its quote reserve. 25,000 fails this check and 75,000 passes.",
    art: <>
      <text x="220" y="27">50,000 ADA minimum</text>
      <text className="pool" textAnchor="start" x="20" y="60">25,000 ADA</text>
      <rect className="shortfall" x="20" y="76" width="100" height="18" rx="3" />
      <path className="spot" d="M132 81l8 8m0-8-8 8" />
      <text className="good" textAnchor="start" x="20" y="133">75,000 ADA</text>
      <rect className="sufficient" x="20" y="149" width="300" height="18" rx="3" />
      <path className="accent" d="M328 158l4 4 8-9" />
      <path className="guide dash" d="M220 37V183" />
    </>,
  },
  {
    title: "Freshness",
    text: "Reads fail once the contract’s age limit is exceeded.",
    description: "With a six-minute freshness limit, a read fails if its validity interval extends past six minutes after the last observation.",
    art: <>
      <TimeAxis step={80} />
      <rect className="sufficient" x="20" y="60" width="160" height="78" rx="3" />
      <path className="guide dash" d="M180 38V155" />
      <path className="accent draw" pathLength={1} d="M20 99H180" />
      <path className="spot dash" d="M180 99H340" />
      <circle className="fresh" cx="20" cy="99" r="4" />
      <circle className="fresh" cx="180" cy="99" r="4" />
      <text className="good" textAnchor="start" x="20" y="43">Last update</text>
      <text x="180" y="24">6 min limit</text>
      <text className="pool" x="260" y="79">Stale</text>
      <path className="spot" d="M256 95l8 8m0-8-8 8" />
    </>,
  },
];

function Icon({ name }: { name: IconName }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{icons[name]}</svg>;
}

function ReaderCode() {
  const code = useRef<HTMLPreElement>(null);
  const [copy, setCopy] = useState("Copy");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copyCode() {
    const snippet = code.current;
    if (!snippet?.textContent) return;
    clearTimeout(timer.current);
    try { await navigator.clipboard.writeText(snippet.textContent); setCopy("Copied"); }
    catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(snippet);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopy("Select to copy");
    }
    timer.current = setTimeout(() => setCopy("Copy"), 2500);
  }
  return <figure className="code">
    <figcaption>
      <span>your-validator.ak</span>
      <button type="button" onClick={() => void copyCode()} aria-label="Copy Aiken reader example">
        <span aria-live="polite">{copy}</span>
        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9" height="10" rx="2" /><path d="M12 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" /></svg>
      </button>
    </figcaption>
    <pre ref={code}><code><span className="dim">use</span> dwelt{"\n\n"}
      <span className="dim">let</span> reading = dwelt.<span className="fn">read</span>({"\n"}
      {"  tx, dwelt.preprod_tmin,\n"}
      ){"\n"}<span className="dim">let</span> price = reading.<span className="fn">twap</span></code></pre>
  </figure>;
}

function Actions() {
  return <div className="actions">
    <a className="btn btn-solid" href="/demo">Lending demo
      <svg width="19" height="18" viewBox="0 0 20 18" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true"><path d="M2 9h15m-6-6 6 6-6 6" /></svg>
    </a>
    <a className="btn btn-line" href="/feeds">View feeds</a>
  </div>;
}

const guardDuration = 6000;

function Defences() {
  const section = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(0);
  const [playing, setPlaying] = useState(() => !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [visible, setVisible] = useState(false);
  const active = guards[selected];
  const running = playing && visible;

  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const updateMotion = () => setPlaying(!motion.matches);
    let inView = false;
    const updateVisibility = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.intersectionRatio >= 0.5;
      updateVisibility();
    }, { threshold: 0.5 });
    observer.observe(section.current!);
    document.addEventListener("visibilitychange", updateVisibility);
    motion.addEventListener("change", updateMotion);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", updateVisibility);
      motion.removeEventListener("change", updateMotion);
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setSelected((selected + 1) % guards.length), guardDuration);
    return () => window.clearTimeout(timer);
  }, [running, selected]);

  return <div className="guards" ref={section}>
    <div>
      <h2>Four checks stand between a pool and your contract.</h2>
      <div className="guard-list" role="group" aria-label="Defences"
        onFocus={event => { if (event.target.matches(":focus-visible")) setPlaying(false); }}>
        {guards.map((guard, index) => <button type="button" key={guard.title} className="guard"
          onClick={() => setSelected(index)} aria-pressed={selected === index} aria-controls="guard-visual">
          <span>{guard.title}</span><span>{guard.text}</span>
          {running && selected === index && <i aria-hidden="true" style={{ animationDuration: guardDuration + "ms" }} />}
        </button>)}
      </div>
    </div>
    <div className="guard-view">
      <div id="guard-visual" aria-live={running ? "off" : "polite"} aria-atomic="true">
        <p>{active.text}</p>
        <div className="guard-art" role="img" aria-label={active.description}>
          <svg key={selected} viewBox="0 0 360 208" textAnchor="middle" aria-hidden="true">{active.art}</svg>
        </div>
      </div>
      <button type="button" className="guard-toggle" onClick={() => setPlaying(!playing)}
        aria-label={playing ? "Pause automatic checks" : "Play automatic checks"}
        title={playing ? "Pause" : "Play"}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d={playing ? "M7 5v10M13 5v10" : "m7 4 9 6-9 6z"} /></svg>
      </button>
    </div>
  </div>;
}

function DemoVideo() {
  const [state, setState] = useState<"preview" | "loading" | "ready">("preview");
  const player = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (state !== "loading" || !player.current) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    player.current.focus({ preventScroll: true });
    player.current.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "instant" : "smooth" });
  }, [state]);

  return <div className="wrap demo-video" aria-busy={state === "loading"}>
    {state === "preview" ? (
      <button type="button" aria-label="Play the Dwelt demo" onClick={() => setState("loading")}>
        <svg viewBox="0 0 40 40" aria-hidden="true">
          <path d="M16 12.8a1 1 0 0 0-1.5.87v12.66a1 1 0 0 0 1.5.87l11-6.33a1 1 0 0 0 0-1.74z" />
        </svg>
      </button>
    ) : (
      <iframe
        ref={player}
        src="https://www.youtube.com/embed/s0MtlvH5VeU?autoplay=1&playsinline=1"
        title="Dwelt — A Trust-Minimized TWAP Oracle for Cardano"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
        referrerPolicy="strict-origin-when-cross-origin"
        allowFullScreen
        onLoad={() => setState("ready")}
      />
    )}
  </div>;
}

function Landing() {
  useEffect(() => {
    document.title = "Dwelt: Trust-minimized TWAP Oracle for Cardano DeFi";
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
    prefetchPrice();
  }, []);

  return <div className="landing">
    <Header />
    <main id="content" tabIndex={-1}>
      <section className="wrap hero" id="overview">
        <h1>Trust-minimized TWAP Oracle for <span>Cardano DeFi</span></h1>
        <p className="lede">Dwelt gives Cardano tokens a price that DeFi protocols can build on.</p>
        <Actions />
      </section>

      <section className="wrap facts" aria-label="Native feed defaults">
        {facts.map(([figure, text]) => <div key={text}><strong>{figure}</strong><p>{text}</p></div>)}
      </section>

      <DemoVideo />

      <section className="section" id="how">
        <div className="wrap">
          <h2>A price has to stay before it counts.</h2>
          <HoldSim />
          <div className="process">
            <ol>
              <li>
                <h3>Observe the pool</h3>
                <p>Anyone can submit an observation. Dwelt checks the DEX pool on Cardano and reads the spot price from its reserves.</p>
              </li>
              <li>
                <h3>Confirm the move</h3>
                <p>Two consecutive samples must support a move. Dwelt then limits how fast the price can change.</p>
              </li>
              <li>
                <h3>Read the price</h3>
                <p>Contracts can use Dwelt’s time-weighted average price (TWAP) to check a signed quote, value collateral or settle a price prediction.</p>
              </li>
            </ol>
            <a className="preview-link" href="/demo#preview">Preview a loan with the live feed <span aria-hidden="true">→</span></a>
          </div>
        </div>
      </section>

      <section className="section" id="why">
        <div className="wrap">
          <h2>A signed price asks you to trust a key.</h2>
          <div className="lanes">
            {lanes.map((lane) => <article className="lane" key={lane.name}>
              <h3>{lane.name}</h3>
              <p>{lane.note}</p>
              <div className="track">
                {lane.nodes.map(([icon, label], i) => <Fragment key={label}>
                  {i > 0 && <span className="wire" aria-hidden="true" />}
                  <div className={i === 1 ? "node core" : "node"}><span><Icon name={icon} /></span><small>{label}</small></div>
                </Fragment>)}
              </div>
            </article>)}
          </div>
        </div>
      </section>

      <section className="section" id="guards">
        <div className="wrap">
          <Defences />
        </div>
      </section>

      <section className="section" id="read">
        <div className="wrap">
          <h2>Read it from your contract.</h2>
          <p className="lede">One reference input. Nothing to spend. <a className="preview-link" href="/docs/aiken">Aiken guide →</a></p>
          <div className="build">
            <ReaderCode />
            <span className="link" aria-hidden="true" />
            <figure className="reading">
              <figcaption>Formatted example</figcaption>
              <dl>
                <div><dt>TWAP · ADA per 100M tMIN</dt><dd className="fn">1.1769</dd></div>
                <div><dt>as_of</dt><dd>2 min ago</dd></div>
                <div><dt>effective_window_ms</dt><dd>1,860,000</dd></div>
                <div><dt>base</dt><dd>tMIN</dd></div>
                <div><dt>quote</dt><dd>ADA</dd></div>
              </dl>
            </figure>
          </div>
        </div>
      </section>

      <section className="section closing">
        <div className="wrap">
          <div>
            <h2>Try the demo.</h2>
            <p className="lede">Supply ADA or borrow against collateral priced by Dwelt.</p>
          </div>
          <Actions />
        </div>
      </section>
    </main>
    <footer className="wrap foot">
      <Brand />
      <nav aria-label="Footer">
        <a href="#how">How it works</a>
        <a href="#guards">Defences</a>
        <a href="/docs">Docs</a>
        <GitHub />
      </nav>
    </footer>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Landing />);
