import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { FeedArt } from "./feed-art";
import { HoldSim } from "./hold-sim";
import { Brand, GitHub, Header } from "./header";
import "./landing.css";

const icons = {
  exchange: <path d="M5 19v-9M12 19V5M19 19v-6" />,
  key: <><circle cx="8" cy="12" r="3.5" /><path d="M11.5 12H20M17 12v3M20 12v2" /></>,
  contract: <><rect x="5" y="4" width="14" height="16" rx="3" /><path d="M9 9h6M9 13h4" /></>,
  pool: <><circle cx="9.5" cy="12" r="5" /><circle cx="14.5" cy="12" r="5" /></>,
  validator: <><path d="M12 3.5l7 3v5.2c0 4-2.9 7.3-7 8.8-4.1-1.5-7-4.8-7-8.8V6.5z" /><path d="M9 12l2.2 2.2 4-4.2" /></>,
};
type IconName = keyof typeof icons;

const facts = [
  ["2", "samples in a row before a price counts"],
  ["0.5%", "maximum move per minute after warmup"],
  ["50,000 ADA", "minimum quote reserve in the pool"],
  ["0", "authorized price signers"],
];

const lanes: { name: string; tone: string; note: string; nodes: [IconName, string][] }[] = [
  { name: "Signed feed", tone: "risk", note: "Price provenance depends on the reporter.",
    nodes: [["exchange", "Exchange"], ["key", "Signing key"], ["contract", "Contract"]] },
  { name: "Dwelt", tone: "safe", note: "The feed validator checks the pool on chain.",
    nodes: [["pool", "DEX pool"], ["validator", "Feed validator"], ["contract", "Contract"]] },
];

const stages: { title: string; text: string; art: ReactNode }[] = [
  {
    title: "Pool",
    text: "Every price starts in a real DEX pool.",
    art: <>
      <path fill="#182c27" d="M4 17v18c0 9 33 9 33 0V17" />
      {[35,29,23].map(y => <path key={y} d={`M4 ${y}c0 9 33 9 33 0`} />)}
      <ellipse cx="20.5" cy="17" rx="16.5" ry="7" fill="#244538" />
      <path stroke="#8aadfa" fill="#16243a" d="M28 24v15c0 7 27 7 27 0V24Z" />
      <g stroke="#8aadfa">
        <ellipse cx="41.5" cy="24" rx="13.5" ry="6" fill="#243a59" />
        <path d="M28 29c0 7 27 7 27 0M28 34c0 7 27 7 27 0" />
      </g>
    </>,
  },
  {
    title: "Observe",
    text: "Anyone can record that price on chain.",
    art: <>
      <path d="M3 24 29 11l26 13-26 13Z" fill="#163831" />
      <path d="M3 30l26 13 26-13M29 8v7M3 16v4m52-4v4" opacity=".65" />
      <ellipse cx="29" cy="24" rx="12" ry="6" />
      <ellipse cx="29" cy="24" rx="5" ry="2.5" fill="currentColor" />
    </>,
  },
  {
    title: "Confirm",
    text: "Two samples in a row must support the move.",
    art: <>
      <path d="M3 18 20 9l16 8v17l-16 9-17-9Z" fill="#13201f" stroke="#63817b" />
      <path d="m10 26 5 5 9-11" stroke="#98b6b0" />
      <path d="M22 18 39 9l16 8v17l-16 9-17-9Z" fill="#193d32" />
      <path d="m31 26 5 5 10-11" strokeWidth="2" />
    </>,
  },
  {
    title: "Read",
    text: "Contracts reject the average if it goes stale.",
    art: <>
      <path d="M5 11h43a4 4 0 0 1 4 4v22a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4Z" fill="#142d26" />
      <path d="M5 18h47M10 14.5h1m3 0h1m3 0h1M20 25l-5 5 5 5m17-10 5 5-5 5M31 23l-5 14" />
    </>,
  },
];

const guards = [
  {
    title: "Twice in a row",
    text: "An isolated outlier against a stable history is filtered.",
    description: "One spike is ignored. The confirmed price moves at the second consecutive higher sample.",
    art: <>
      <path className="guide" d="M16 112H324M16 54H324" />
      <path className="spot dash" d="M20 112H58V40H96V112H210V54H320" />
      <path className="confirmed draw" pathLength={1} d="M20 112H248V54H320" />
      {[20,96,134,172].map(cx => <circle className="sample" key={cx} cx={cx} cy="112" r="3" />)}
      <circle className="sample" cx="58" cy="40" r="4" />
      <circle className="sample" cx="210" cy="54" r="4" />
      <circle className="accepted" cx="248" cy="54" r="4.5" />
      <text className="pool" x="58" y="23">Ignored</text>
      <text className="pool" x="210" y="36">1</text>
      <text className="result" x="248" y="36">2</text>
      <text className="result" x="285" y="81">Confirmed</text>
      <text x="170" y="149">Samples 3 min apart in this example</text>
    </>,
  },
  {
    title: "Speed limit",
    text: "After warmup, the price moves at most 0.5% a minute.",
    description: "A sustained pool jump at minute 3 causes the first capped move at minute 6. Each 3-minute step is limited to 1.5%.",
    art: <>
      <path className="guide" d="M20 119H320M20 40H320" />
      <path className="spot dash" d="M20 119H70V40H320" />
      <path className="confirmed draw" pathLength={1} d="M20 119H120V100H170V80H220V60H270V40H320" />
      <text className="pool" x="97" y="24">Pool spot</text>
      <text className="result" x="254" y="98">Confirmed</text>
      <text x="254" y="114">≤ 1.5% per step</text>
      {[0,3,6,9,12,15,18].map(min => <text key={min} x={20 + min * 50 / 3} y="149">{min}m</text>)}
    </>,
  },
  {
    title: "Depth check",
    text: "Pools that are too thin are refused.",
    description: "The pool needs at least 50,000 ADA in its quote reserve. 25,000 fails this check and 75,000 passes.",
    art: <>
      <path className="guide dash" d="M204 34V148" />
      <text x="204" y="23">50,000 ADA minimum</text>
      <text className="pool" textAnchor="start" x="24" y="52">25,000 ADA</text>
      <rect className="shortfall" x="24" y="62" width="90" height="14" rx="3" />
      <path className="spot" d="M125 65l8 8m0-8-8 8" />
      <text className="good" textAnchor="start" x="24" y="112">75,000 ADA</text>
      <rect className="sufficient" x="24" y="122" width="270" height="14" rx="3" />
      <path className="accent" d="M304 129l4 4 8-9" />
    </>,
  },
  {
    title: "Freshness",
    text: "Reads fail once the contract’s age limit is exceeded.",
    description: "With a six-minute freshness limit, a read fails if its validity interval extends past six minutes after the last observation.",
    art: <>
      <path className="guide" d="M20 84H320" />
      <path className="accent draw" pathLength={1} d="M20 84H240" />
      <path className="spot dash" d="M240 84H320" />
      {[20,75,130].map(cx => <circle className="fresh" key={cx} cx={cx} cy="84" r="4" />)}
      <text className="good" x="130" y="38">Last update</text>
      <path className="guide" d="M130 48V72M240 38V97M130 102v9h110v-9" />
      <text x="185" y="134">6 min limit</text>
      <text className="pool" x="282" y="57">Stale</text>
      <path className="spot" d="M278 80l8 8m0-8-8 8" />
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
    <pre ref={code}><code><span className="dim">use</span> reader.{'{'}read{'}'}{"\n\n"}
      <span className="dim">let</span> reading = <span className="fn">read</span>({"\n"}
      {"  tx, feed_policy, feed_name,\n  window_ms, max_staleness_ms, warmup,\n"}
      ){"\n"}<span className="dim">let</span> price = reading.<span className="fn">twap</span></code></pre>
  </figure>;
}

function Actions() {
  return <div className="actions">
    <a className="btn btn-solid" href="/demo">Open demo
      <svg width="19" height="18" viewBox="0 0 20 18" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true"><path d="M2 9h15m-6-6 6 6-6 6" /></svg>
    </a>
    <a className="btn btn-line" href="/feeds">View feed</a>
  </div>;
}

function Landing() {
  const [guardIndex, setGuardIndex] = useState(0);
  useEffect(() => {
    document.title = "Dwelt: Trust-minimized TWAP Oracle for Cardano DeFi";
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, []);

  return <div className="landing">
    <Header />
    <main id="content" tabIndex={-1}>
      <section className="wrap hero">
        <div className="hero-copy">
          <h1>Trust-minimized TWAP Oracle for <span>Cardano DeFi</span></h1>
          <p className="lede">Dwelt gives Cardano tokens a price that DeFi protocols can build on.</p>
          <Actions />
        </div>
        <FeedArt />
      </section>

      <section className="wrap facts" aria-label="Native feed defaults">
        {facts.map(([figure, text]) => <div key={text}><strong>{figure}</strong><p>{text}</p></div>)}
      </section>

      <section className="section" id="how">
        <div className="wrap">
          <h2>A price has to stay before it counts.</h2>
          <HoldSim />
          <div className="stages">
            {stages.map((stage) => <article className="stage" key={stage.title}>
              <div className="stage-art">
                <svg viewBox="0 0 58 52" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">{stage.art}</svg>
              </div>
              <h3>{stage.title}</h3>
              <p>{stage.text}</p>
            </article>)}
          </div>
        </div>
      </section>

      <section className="section" id="why">
        <div className="wrap">
          <h2>A signed price asks you to trust a key.</h2>
          <div className="lanes">
            {lanes.map((lane) => <article className={`lane ${lane.tone}`} key={lane.name}>
              <header>{lane.name}</header>
              <div className="track">
                {lane.nodes.map(([icon, label], i) => <Fragment key={label}>
                  {i > 0 && <span className="wire" aria-hidden="true" />}
                  <div className={i === 1 ? "node core" : "node"}><span><Icon name={icon} /></span><small>{label}</small></div>
                </Fragment>)}
              </div>
              <p>{lane.note}</p>
            </article>)}
          </div>
        </div>
      </section>

      <section className="section" id="guards">
        <div className="wrap">
          <div className="guards">
            <div>
              <h2>Four checks stand between a pool and your contract.</h2>
              <div className="guard-list" role="group" aria-label="Defences">
                {guards.map((guard, index) => <button type="button" key={guard.title} className="guard"
                  onClick={() => setGuardIndex(index)} aria-pressed={guardIndex === index} aria-controls="guard-visual">
                  <span>{guard.title}</span><span>{guard.text}</span>
                </button>)}
              </div>
            </div>
            <div className="guard-art" id="guard-visual" role="img" aria-label={guards[guardIndex].description}>
              <svg key={guardIndex} viewBox="0 0 340 168" textAnchor="middle" aria-hidden="true">{guards[guardIndex].art}</svg>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="read">
        <div className="wrap">
          <h2>Read it from your contract.</h2>
          <p className="lede">One reference input. Nothing to spend.</p>
          <div className="build">
            <ReaderCode />
            <span className="link" aria-hidden="true" />
            <figure className="reading">
              <figcaption>Formatted example</figcaption>
              <dl>
                <div><dt>TWAP · ADA/tMIN</dt><dd className="fn">0.000000011769</dd></div>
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
        <a href="#read">Builders</a>
        <GitHub />
      </nav>
    </footer>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Landing />);
