import { useEffect, useRef, useState, type ReactNode } from "react";
import { checkExpiry, Dwelt, type Price } from "dwelt-sdk";
import { explorer } from "./market";

const tokens = /"[^"\n]*"|'[^'\n]*'|\b(?:import|from|new|let|use|pub|fn|const|await|expect|if|else|return|true|false|null)\b|\b\w+(?=\()|\b\d[\d_]*\b|=>/g;

function Highlight({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let start = 0;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    const end = index + token.length;
    const type = /^["']/.test(token) ? "string" : /^\d/.test(token) ? "number"
      : text[end] === "(" ? "call" : "keyword";
    parts.push(text.slice(start, index), <span key={index} className={`syntax-${type}`}>{token}</span>);
    start = end;
  }
  return <>{parts}{text.slice(start)}</>;
}

export function Code({ title, children, action, result }: {
  title: ReactNode; children: string; action?: ReactNode; result?: ReactNode;
}) {
  const code = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(children);
      setFeedback("Copied");
    } catch {
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
      setFeedback("Select to copy");
    }
  }
  return <div className="doc-code">
    <div className="code-toolbar">
      <div className="code-heading">{title}</div>
      {action}
      <button type="button" className="code-copy" aria-label="Copy code" onClick={copy}>
        <span aria-live="polite">{feedback}</span>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          {feedback === "Copied" ? <path d="m3 10 5 5 9-10" /> : <>
            <rect x="7" y="7" width="10" height="11" rx="2" />
            <path d="M4.5 13H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v.5" />
          </>}
        </svg>
      </button>
    </div>
    <pre><code ref={code}><Highlight text={children} /></code></pre>
    {result}
  </div>;
}

const install = {
  npm: "npm install dwelt-sdk",
  pnpm: "pnpm add dwelt-sdk",
  yarn: "yarn add dwelt-sdk",
  bun: "bun add dwelt-sdk",
};

export function Install() {
  const [manager, choose] = useState<keyof typeof install>("npm");
  const options = <div className="package-list" role="group" aria-label="Package manager">
    {(Object.keys(install) as (keyof typeof install)[]).map(name => <button type="button" key={name} aria-pressed={manager === name}
      onClick={() => choose(name)}>{name}</button>)}
  </div>;
  return <Code title={options}>{install[manager]}</Code>;
}

const priceExample = `import { Dwelt } from "dwelt-sdk";

const dwelt = new Dwelt({ network: "preprod" });
const feed = await dwelt.getPrice("tUSDM/ADA");

console.log(feed.status === "live" ? feed.price : feed.status);`;

export function PriceExample() {
  const [reading, setReading] = useState<Price>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (reading?.status !== "live") return;
    const expire = () => setReading(checkExpiry(reading));
    const timer = setTimeout(() => setReading(checkExpiry(reading, reading.expiresAtMs)), Math.max(0, reading.expiresAtMs - Date.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [reading]);

  async function run() {
    setPending(true);
    setFailed(false);
    setReading(undefined);
    try {
      const dwelt = new Dwelt({ network: "preprod" });
      setReading(await dwelt.getPrice("tUSDM/ADA"));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  const action = <button type="button" className="run-code" onClick={run} disabled={pending}>
    <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2v12l10-6z" /></svg>
    {pending ? "Running…" : "Run"}
  </button>;
  const url = reading && explorer("preprod", reading.output.split("#")[0]);
  const result = <div role="status" className="code-result">
    {failed && <span>Couldn’t reach the feed. Run the example again.</span>}
    {reading && <>
      {reading.status === "live"
        ? <span><strong>{reading.price}</strong> ADA per tUSDM</span>
        : <a href={`/docs/status#${reading.status}`}>{reading.status}</a>}
      {url && <a target="_blank" rel="noreferrer" href={url}>Transaction ↗</a>}
    </>}
  </div>;
  return <Code title="price.ts" action={action} result={result}>{priceExample}</Code>;
}
