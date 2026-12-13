import { useEffect } from "react";
import { MAINNET_FEEDS, pairId } from "../src/feed-catalog.js";
import { nativeRequests, type NativePair } from "./feed-requests";
import type { DemoNetwork } from "./market";
import { prefetchPools } from "./pool-feed";

const oracles: { v1?: NativePair; v2: NativePair }[] = [
  { v1: "", v2: "tmin-ada-v2" },
  { v1: "tusdm-ada", v2: "tusdm-ada-v2" },
  { v2: "usdcx-ada-v2" },
];
const pools = [...MAINNET_FEEDS].sort((a, b) => a.baseSymbol.localeCompare(b.baseSymbol, "en"));

export function FeedPicker({ id, name, network = "preprod", primary = "tMIN/ADA", onSelect }: {
  id: string; name: string; network?: DemoNetwork; primary?: string; onSelect: (id: string) => void;
}) {
  const pair = network === "preprod" ? oracles.find(p => p.v1 === id || p.v2 === id) : undefined;
  const v1Id = pair?.v1;
  const v2 = pair?.v2 === id;
  const version = pair ? (v2 ? "V2" : "V1") : "";
  useEffect(() => {
    document.title = [name, version, "Dwelt"].filter(Boolean).join(" · ");
  }, [name, version]);

  return <div className="feed-choice">
    <h1 className="feed-picker">
      {name}
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m5 8 5 5 5-5" /></svg>
      <select aria-label="Select price feed" value={id} onFocus={prefetchPools} onPointerEnter={prefetchPools}
        onChange={event => onSelect(event.target.value)}>
        {id === "unknown" && <option disabled value={id}>Select a feed</option>}
        {network === "preprod" ? <optgroup label="Preprod · Dwelt oracles">
          {oracles.map(row => <option key={row.v2} value={v2 ? row.v2 : row.v1 ?? row.v2}>
            {nativeRequests[row.v2].symbol}/ADA
          </option>)}
        </optgroup> : <optgroup label={network === "devnet" ? "Local devnet" : "Preview"}>
          <option value="">{primary}</option>
        </optgroup>}
        <optgroup label="Mainnet · Read-only pools">
          {pools.map(feed => <option key={pairId(feed)} value={pairId(feed)}>{feed.baseSymbol}/ADA</option>)}
        </optgroup>
      </select>
    </h1>
    {pair && (v1Id === undefined ? <span className="feed-version">{version}</span> :
      <div className="feed-versions" role="group" aria-label="Oracle version">
        <button type="button" aria-pressed={!v2} title="V1 · Lending" onClick={() => v2 && onSelect(v1Id)}>V1</button>
        <button type="button" aria-pressed={v2} title="V2 · Composite" onClick={() => !v2 && onSelect(pair.v2)}>V2</button>
      </div>)}
  </div>;
}
