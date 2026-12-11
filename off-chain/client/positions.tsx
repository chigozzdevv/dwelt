import { Fragment, useState } from "react";
import { PRICE_SCALE, isLiquidatable, liquidationPrice, settlePosition, type Position, type PriceReading } from "../src/index.js";
import { activeMark, ada, isLive, leverageText, markText, outageDeadline, share, shorten, timestamp, units, type MarketView, type RunAction } from "./market";

interface Props {
  view: MarketView;
  reading: PriceReading | null;
  positions: Position[] | null;
  owner?: string;
  busy: boolean;
  provenOutage: boolean;
  lp?: boolean;
  run: RunAction;
  openWallet: () => void;
}

export function Positions({ view, reading, positions, owner, busy, provenOutage, lp, run, openWallet }: Props) {
  const [publicList, setPublicList] = useState(false);
  const [amending, amend] = useState<string>();
  const [extraMargin, setExtraMargin] = useState("");
  const mark = activeMark(view, reading);
  const live = isLive(view, reading);
  const deadline = outageDeadline(view, reading);
  const refundReady = provenOutage || (deadline !== null && reading !== null && reading.asOfMs >= deadline);
  const mine = positions?.filter((p) => owner === (lp ? p.lp : p.trader));
  const atRisk = view.usd && live && mark !== null
    ? positions?.filter((p) => isLiquidatable(p, mark, view.usd!.maintenanceBps)) : undefined;
  const showPublic = !lp && Boolean(view.usd) && publicList;
  const rows = showPublic ? atRisk : mine;
  const title = lp ? "Matched offers" : "Positions";

  function empty() {
    if (!positions) return "Positions unavailable";
    if (showPublic) return live ? "No positions eligible for liquidation" : "Liquidations require a fresh USD mark";
    if (!owner) return `Connect your wallet to view ${lp ? "matched offers" : "positions"}`;
    return lp ? "No matched offers" : "No open positions";
  }

  return <section className="positions-panel">
    <div className="panel-heading">
      {!lp && view.usd ? <div className="position-tabs" aria-label="Position view">
        <button type="button" aria-pressed={!showPublic} onClick={() => setPublicList(false)}>My positions</button>
        <button type="button" aria-pressed={showPublic} onClick={() => setPublicList(true)}>Liquidations{atRisk ? ` (${atRisk.length})` : ""}</button>
      </div> : <h2>{title}</h2>}
      {rows && <span>{rows.length}</span>}
    </div>
    {!rows?.length ? <div className="empty-panel">{empty()}</div> : <div className="table-scroll"><table><thead><tr>
      <th>{showPublic || lp ? "Trader" : "Market"}</th><th>Side</th><th>Size</th><th>Entry ({view.quote})</th><th>Margin</th>
      {lp && <th>LP reserve</th>}<th title="Entry exposure divided by posted margin">Leverage</th>{view.usd && <th>Liquidation (USD)</th>}
      <th>{lp ? "Trader P&L" : "Unrealized P&L"}</th><th>Actions</th>
    </tr></thead><tbody>
      {rows.map((position) => {
        const id = share(position.utxo.input);
        const mineToTrade = owner === position.trader && !showPublic && !lp;
        const threshold = view.usd ? liquidationPrice(position, view.usd.maintenanceBps) : null;
        const profit = mark === null || !live ? null : settlePosition(position, mark, view.usd ? "usd" : undefined).pnl;
        return <Fragment key={id}><tr>
          <td title={showPublic || lp ? position.trader : undefined}>{showPublic || lp ? shorten(position.trader) : view.pair}</td>
          <td className={position.side === "long" ? "positive" : "negative"}>{position.side === "long" ? "Long" : "Short"}</td>
          <td>{units(position.size, view.decimals)} {view.base}</td><td>{markText(position.entryPrice, view.decimals)}</td>
          <td>{units(position.margin)} ADA</td>{lp && <td>{units(position.reserve)} ADA</td>}
          <td>{leverageText(position.size, view.usd ? PRICE_SCALE : position.entryPrice, position.margin)}</td>
          {view.usd && <td>{threshold === null ? "None" : markText(threshold, 6)}</td>}
          <td className={profit === null ? "" : profit >= 0n ? "positive" : "negative"}>{profit === null ? "—" : `${profit > 0n ? "+" : ""}${units(profit)} ADA`}</td>
          <td className="table-actions">
            {mineToTrade && <><button className="text-button" type="button" disabled={busy} onClick={() => { amend(amending === id ? undefined : id); setExtraMargin(""); }}>Add margin</button>
              <button className="secondary-button" type="button" disabled={busy || !live} onClick={() => run((market) => market.closePosition(position), "Position closed")}>Close</button></>}
            {showPublic && <button className="secondary-button" type="button" disabled={busy || !live} onClick={() => {
              if (!owner) { openWallet(); return; }
              run((market) => market.liquidatePosition(position), "Position liquidated");
            }}>{owner ? "Liquidate" : "Connect wallet"}</button>}
            {!showPublic && view.usd && (refundReady || !live) && <button type="button" className="secondary-button" disabled={busy || !refundReady}
              title={refundReady ? "Return the posted margin and LP reserve to their owners" : `Earliest refund ${timestamp(deadline)}`}
              onClick={() => run((market) => market.exitOnOutage(position), "Margin and reserve refunded")}>Outage refund</button>}
            {lp && live && !refundReady && <span className="muted">In use</span>}
          </td>
        </tr>{mineToTrade && amending === id && <tr><td colSpan={view.usd ? 9 : 8}><form className="inline-form" onSubmit={(event) => {
          event.preventDefault();
          const value = ada(extraMargin);
          if (value) run((market) => market.addMargin(position, value), "Margin added");
        }}><label>Additional margin <input inputMode="decimal" placeholder="0.00 ADA" value={extraMargin} onChange={(event) => setExtraMargin(event.target.value)} /></label>
          <button type="submit" className="secondary-button" disabled={busy || !ada(extraMargin)}>Confirm</button></form></td></tr>}</Fragment>;
      })}
    </tbody></table></div>}
  </section>;
}
