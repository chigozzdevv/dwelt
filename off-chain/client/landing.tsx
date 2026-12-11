import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { HoldSim } from "./hold-sim";
import { SignalField } from "./signal-field";
import "./landing.css";

const REPO = "https://github.com/chigozzdevv/dwelt";
const READER = `use reader.{read}

let price = read(
  tx, feed_policy, feed_name,
  window_ms, max_staleness_ms, warmup,
).twap`;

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
  ["0.5%", "is the most the price can move in a minute"],
  ["50,000 ADA", "is the smallest pool Dwelt will read"],
  ["0", "authorized price signers"],
];

const lanes: { name: string; tone: string; note: string; nodes: [IconName, string][] }[] = [
  { name: "Signed feed", tone: "risk", note: "Price provenance depends on the reporter.",
    nodes: [["exchange", "Exchange"], ["key", "Signing key"], ["contract", "Contract"]] },
  { name: "Dwelt", tone: "safe", note: "The contract checks the pool itself.",
    nodes: [["pool", "DEX pool"], ["validator", "Feed validator"], ["contract", "Contract"]] },
];

const stages: { title: string; text: string; art: ReactNode }[] = [
  {
    title: "Pool",
    text: "Every price starts in a real DEX pool.",
    art: <div className="mini">
      <div className="mini-head"><span className="coins"><i /><i /></span>tMIN / ADA</div>
      <div className="meter"><span><b style={{ width: "74%" }} /></span>ADA</div>
      <div className="meter"><span><b style={{ width: "58%" }} /></span>tMIN</div>
    </div>,
  },
  {
    title: "Observe",
    text: "Anyone can record that price on chain.",
    art: <ul className="mini checks"><li>Real pool</li><li>Deep enough</li><li>Spaced in time</li></ul>,
  },
  {
    title: "Confirm",
    text: "A price counts once it shows up twice in a row.",
    art: <svg viewBox="0 0 200 110" aria-hidden="true">
      <line className="ink dash" x1="62" y1="34" x2="150" y2="34" />
      <polyline className="accent draw" pathLength={1} points="10,82 126,82 152,34 190,34" />
      <circle className="ring" cx="86" cy="34" r="4.5" /><circle className="dot" cx="126" cy="34" r="4.5" />
      <text className="num" x="86" y="18" textAnchor="middle">1</text><text className="num" x="126" y="18" textAnchor="middle">2</text>
    </svg>,
  },
  {
    title: "Read",
    text: "Contracts read the average, and stop if it goes stale.",
    art: <div className="mini"><code>read(tx, …)</code><span className="ticked">Fresh</span><span className="ticked">Warmed up</span></div>,
  },
];

const guards: { title: string; text: string; art: ReactNode }[] = [
  {
    title: "Twice in a row",
    text: "An isolated outlier against a stable history is filtered.",
    art: <svg viewBox="0 0 320 140" aria-hidden="true">
      <polyline className="accent draw" pathLength={1} points="20,100 228,100 264,48 300,48" />
      {[48, 84, 156].map((cx) => <circle key={cx} className="speck" cx={cx} cy="100" r="3" />)}
      <line className="warn dash" x1="120" y1="52" x2="120" y2="92" />
      <circle className="warn-ring" cx="120" cy="40" r="5" /><text className="label bad" x="120" y="22" textAnchor="middle">ignored</text>
      <circle className="ring" cx="192" cy="48" r="5" /><circle className="dot" cx="228" cy="48" r="5" /><circle className="dot" cx="264" cy="48" r="5" />
      <text className="label" x="192" y="30" textAnchor="middle">1</text><text className="label good" x="228" y="30" textAnchor="middle">2</text>
    </svg>,
  },
  {
    title: "Speed limit",
    text: "The price moves at most 0.5% a minute.",
    art: <svg viewBox="0 0 320 140" aria-hidden="true">
      <polyline className="warn dash" points="20,106 60,106 72,34 300,34" />
      <polyline className="accent draw" pathLength={1} points="20,106 60,106 244,34 300,34" />
      <path className="ink" d="M92 106a32 32 0 0 0-3.4-14.2" />
      <text className="label bad" x="84" y="24">pool</text><text className="label good" x="168" y="92">Dwelt</text>
    </svg>,
  },
  {
    title: "Depth check",
    text: "Pools that are too thin are refused.",
    art: <svg viewBox="0 0 320 140" aria-hidden="true">
      <line className="ink dash" x1="150" y1="16" x2="150" y2="126" /><text className="label" x="158" y="22">minimum depth</text>
      <text className="label" x="30" y="48">thin pool</text><rect className="warn-box" x="30" y="56" width="78" height="16" rx="4" />
      <path className="warn" d="M120 59l10 10M130 59l-10 10" />
      <text className="label" x="30" y="96">deep pool</text><rect className="soft" x="30" y="104" width="236" height="16" rx="4" />
      <path className="accent" d="M278 112l5 5 9-10" />
    </svg>,
  },
  {
    title: "Freshness",
    text: "If updates stop, reads fail.",
    art: <svg viewBox="0 0 320 140" aria-hidden="true">
      <rect className="stale" x="214" y="34" width="86" height="72" rx="6" /><text className="label bad" x="257" y="54" textAnchor="middle">stale</text>
      <line className="ink" x1="20" y1="80" x2="300" y2="80" />
      {[40, 76, 112, 148].map((cx) => <circle key={cx} className="dot" cx={cx} cy="80" r="4" />)}
      <path className="ink dash" d="M148 100v10h66v-10" /><text className="label" x="181" y="126" textAnchor="middle">max age</text>
      <path className="warn" d="M251 74l12 12M263 74l-12 12" />
    </svg>,
  },
];

function Icon({ name }: { name: IconName }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{icons[name]}</svg>;
}

function Mark() {
  return <svg className="mark" viewBox="0 0 22 16" aria-hidden="true">
    <polygon points="5,0 10,0 5,16 0,16" /><polygon points="17,0 22,0 17,16 12,16" />
  </svg>;
}

function ReaderCode() {
  const code = useRef<HTMLPreElement>(null);
  const [copy, setCopy] = useState("Copy");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copyCode() {
    clearTimeout(timer.current);
    try { await navigator.clipboard.writeText(READER); setCopy("Copied"); }
    catch {
      const selection = window.getSelection();
      if (selection && code.current) {
        const range = document.createRange();
        range.selectNodeContents(code.current);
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
      <span className="dim">let</span> price = <span className="fn">read</span>({"\n"}
      {"  tx, feed_policy, feed_name,\n  window_ms, max_staleness_ms, warmup,\n"}
      ).<span className="fn">twap</span></code></pre>
  </figure>;
}

function Landing() {
  const [opened, setOpened] = useState(false);
  const [guardIndex, setGuardIndex] = useState(0);
  const menu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.title = "Dwelt: Trust-minimized TWAP Oracle for Cardano DeFi";
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, []);

  return <div className="landing">
    <header className="bar" onKeyDown={event => {
      if (opened && event.key === "Escape") { setOpened(false); menu.current?.focus(); }
    }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpened(false);
    }}>
      <div className="wrap top">
        <a className="brand" href="/" aria-label="Dwelt home"><span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong></a>
        <button type="button" className="menu" ref={menu} aria-controls="primary-nav" aria-expanded={opened}
          aria-label={opened ? "Close menu" : "Open menu"} onClick={() => setOpened(!opened)}><span /><span /></button>
        <nav aria-label="Primary" id="primary-nav" className={opened ? "open" : undefined} onClick={() => setOpened(false)}>
          <a href="#how">How it works</a>
          <a href="#guards">Defences</a>
          <a href="#read">Builders</a>
          <a href="/demo">Demo</a>
          <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        </nav>
        <a className="btn btn-solid" href="/feeds">View feeds</a>
      </div>
    </header>

    <main id="content" tabIndex={-1}>
      <section className="hero" data-enter>
        <SignalField />
        <div className="wrap">
          <h1>Trust-minimized TWAP Oracle for Cardano DeFi</h1>
          <p className="lede">Dwelt gives Cardano tokens a price that DeFi protocols can build on.</p>
          <div className="actions">
            <a className="btn btn-solid" href="/feeds">View feeds <span aria-hidden="true">→</span></a>
            <a className="btn btn-line" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </div>
          <HoldSim />
        </div>
      </section>

      <section className="wrap facts" aria-label="Native feed defaults">
        {facts.map(([figure, text]) => <div key={text}><strong>{figure}</strong><p>{text}</p></div>)}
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

      <section className="section" id="how">
        <div className="wrap">
          <h2>A price has to stay before it counts.</h2>
          <div className="stages">
            {stages.map((stage) => <article className="stage" key={stage.title}>
              <div className="stage-art">{stage.art}</div>
              <h3>{stage.title}</h3>
              <p>{stage.text}</p>
            </article>)}
          </div>
        </div>
      </section>

      <section className="section" id="guards">
        <div className="wrap">
          <h2>Four checks stand between a pool and your contract.</h2>
          <div className="guards">
            <div className="guard-list" role="group" aria-label="Defences">
              {guards.map((guard, index) => <button type="button" key={guard.title} className="guard"
                onClick={() => setGuardIndex(index)} aria-pressed={guardIndex === index} aria-controls="guard-visual">
                <span>{guard.title}</span><span>{guard.text}</span>
              </button>)}
            </div>
            <div className="guard-art" id="guard-visual" role="img" aria-label={guards[guardIndex].text}>
              <div key={guardIndex}>{guards[guardIndex].art}</div>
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
              <figcaption>Illustrative reading</figcaption>
              <dl>
                <div><dt>TWAP · ADA</dt><dd className="fn">0.000000011769</dd></div>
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
          <Mark />
          <h2>Try the demo.</h2>
          <p className="lede">Supply ADA or borrow against collateral priced by Dwelt.</p>
          <div className="actions">
            <a className="btn btn-solid" href="/demo">Open lending <span aria-hidden="true">→</span></a>
            <a className="btn btn-line" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>
      </section>
    </main>

    <footer className="wrap foot">
      <a className="brand" href="/" aria-label="Dwelt home"><span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong></a>
      <nav aria-label="Footer">
        <a href="/demo">Demo</a>
        <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>
      </nav>
    </footer>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Landing />);
