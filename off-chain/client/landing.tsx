import { useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { HoldSim } from "./hold-sim";
import "./landing.css";

const REPO = "https://github.com/chigozzdevv/dwelt";
const READER = `use reader.{read}

let price = read(
  tx, feed_policy, feed_name,
  window_ms, max_staleness_ms, warmup,
).twap`;

const stages: { title: string; text: string; art: ReactNode }[] = [
  {
    title: "Start with a pool",
    text: "Read authenticated reserves from a Cardano DEX.",
    art: <svg viewBox="0 0 240 112" aria-hidden="true">
      <circle className="art-fill" cx="102" cy="52" r="27" />
      <circle className="art-mint" cx="138" cy="52" r="27" />
      <path className="art-line" d="M78 96h84" /><path className="art-accent" d="M78 96h51" />
    </svg>,
  },
  {
    title: "Record observations",
    text: "Anyone can submit. The validator checks each update.",
    art: <svg viewBox="0 0 240 112" aria-hidden="true">
      <path className="art-line" d="M46 56h148" />
      {[48, 120, 192].map((x, index) => <g key={x}>
        <rect className={index === 2 ? "art-mint" : "art-fill"} x={x - 20} y="36" width="40" height="40" rx="10" />
        <path className={index === 2 ? "art-accent" : "art-line"} d={`M${x - 6} 56l4 4 8-8`} />
      </g>)}
    </svg>,
  },
  {
    title: "Filter sudden moves",
    text: "Consecutive samples and rate limits steady the price.",
    art: <svg viewBox="0 0 240 112" aria-hidden="true">
      <path className="art-muted" d="M24 80h50l18-53 18 53h34l22-34h50" />
      <path className="art-accent" d="M24 80h120l36-18h36" /><circle className="art-point" cx="180" cy="62" r="4" />
    </svg>,
  },
  {
    title: "Read the average",
    text: "Contracts check the TWAP, its age and its history.",
    art: <svg viewBox="0 0 240 112" aria-hidden="true">
      <path className="art-mint" d="M120 20l28 11v24c0 18-12 31-28 38-16-7-28-20-28-38V31z" />
      <path className="art-accent" d="M107 56l9 9 18-20" /><path className="art-line" d="M52 56h24m88 0h24" />
    </svg>,
  },
];

function Mark() {
  return <svg className="mark" viewBox="0 0 22 16" aria-hidden="true">
    <polygon points="5,0 10,0 5,16 0,16" /><polygon points="17,0 22,0 17,16 12,16" />
  </svg>;
}

function ReaderCode() {
  const [copy, setCopy] = useState("Copy");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copyCode() {
    clearTimeout(timer.current);
    try { await navigator.clipboard.writeText(READER); setCopy("Copied"); }
    catch { setCopy("Select to copy"); }
    timer.current = setTimeout(() => setCopy("Copy"), 2500);
  }
  return <figure className="reader-code">
    <figcaption>
      <span>your-validator.ak</span>
      <button type="button" onClick={() => void copyCode()} aria-label="Copy Aiken reader example">
        <span aria-live="polite">{copy}</span>
        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9" height="10" rx="2" /><path d="M12 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" /></svg>
      </button>
    </figcaption>
    <pre><code><span className="code-dim">use</span> reader.{'{'}read{'}'}{"\n\n"}
      <span className="code-dim">let</span> price = <span className="code-accent">read</span>({"\n"}
      {"  tx, feed_policy, feed_name,\n  window_ms, max_staleness_ms, warmup,\n"}
      ).<span className="code-accent">twap</span></code></pre>
  </figure>;
}

function Landing() {
  useEffect(() => { document.title = "Dwelt — On-chain prices for Cardano"; }, []);
  return <div className="landing">
    <header className="bar">
      <div className="wrap top">
        <a className="brand" href="/" aria-label="Dwelt home"><Mark /><strong>Dwelt</strong></a>
        <nav aria-label="Primary">
          <a href="#how">How it works</a><a href="#build">For builders</a>
          <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        </nav>
        <a className="btn btn-small" href="/feeds">View feeds <span aria-hidden="true">↗</span></a>
      </div>
    </header>
    <main>
      <section className="wrap hero">
        <h1>Cardano prices.<br /><span>Verified on-chain.</span></h1>
        <p className="lede">Time-weighted prices from Cardano DEX pools, ready for your contracts.</p>
        <div className="actions">
          <a className="btn btn-solid" href="/feeds">Explore feeds <span aria-hidden="true">→</span></a>
          <a className="text-link" href="/demo">Try lending <span aria-hidden="true">↗</span></a>
        </div>
        <HoldSim />
      </section>
      <section className="wrap process" id="how">
        <h2>From pool to protocol.</h2>
        <div className="stages">{stages.map(stage => <article className="stage" key={stage.title}>
          <div className="stage-art">{stage.art}</div><h3>{stage.title}</h3><p>{stage.text}</p>
        </article>)}</div>
      </section>
      <section className="builder" id="build">
        <div className="wrap build-grid">
          <div className="build-copy">
            <h2>A price your<br />contract can check.</h2>
            <p>Pin a feed. Read its average through a reference input. Reject stale prices.</p>
            <a className="text-link" href={`${REPO}/blob/main/README.md#read-from-a-cardano-contract`} target="_blank" rel="noreferrer">Read the integration guide <span aria-hidden="true">↗</span></a>
          </div>
          <ReaderCode />
        </div>
      </section>
      <section className="wrap closing">
        <h2>See it in a real contract.</h2>
        <a className="btn btn-solid" href="/demo">Open lending <span aria-hidden="true">→</span></a>
      </section>
    </main>
    <footer className="wrap foot">
      <a className="brand" href="/" aria-label="Dwelt home"><Mark /><strong>Dwelt</strong></a>
      <nav aria-label="Footer">
        <a href={`${REPO}/blob/main/README.md`} target="_blank" rel="noreferrer">Docs</a>
        <a href={REPO} target="_blank" rel="noreferrer">GitHub <span aria-hidden="true">↗</span></a>
      </nav>
    </footer>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Landing />);
