import { useEffect } from "react";
import { MAINNET_FEEDS, pairId } from "../src/feed-catalog.js";
import { nativeRequests } from "./feed-requests";
import type { DemoNetwork } from "./market";
import { prefetchPools } from "./pool-feed";

const pools = [...MAINNET_FEEDS].sort((a, b) => a.baseSymbol.localeCompare(b.baseSymbol, "en"));

export function FeedPicker({ id, name, network = "preprod", primary = "tMIN/ADA", onSelect }: {
  id: string; name: string; network?: DemoNetwork; primary?: string; onSelect: (id: string) => void;
}) {
  const oracles = [id === "tmin-ada-v2" ? id : "", id === "tusdm-ada-v2" ? id : "tusdm-ada", "usdcx-ada-v2"] as const;
  useEffect(() => { document.title = name + " · Dwelt"; }, [name]);

  return <h1 className="feed-picker">
    {name}
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m5 8 5 5 5-5" /></svg>
    <select aria-label="Select price feed" value={id} onFocus={prefetchPools} onPointerEnter={prefetchPools}
      onChange={event => onSelect(event.target.value)}>
      {id === "unknown" && <option disabled value={id}>Select a feed</option>}
      {network === "preprod" ? <optgroup label="Preprod · Dwelt oracles">
        {oracles.map(pair => <option key={pair} value={pair}>{nativeRequests[pair].symbol}/ADA</option>)}
      </optgroup> : <optgroup label={network === "devnet" ? "Local devnet" : "Preview"}>
        <option value="">{primary}</option>
      </optgroup>}
      <optgroup label="Mainnet · Read-only pools">
        {pools.map(feed => <option key={pairId(feed)} value={pairId(feed)}>{feed.baseSymbol}/ADA</option>)}
      </optgroup>
    </select>
  </h1>;
}
