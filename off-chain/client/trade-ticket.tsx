import { useState, type FormEvent } from "react";
import { PRICE_SCALE, liquidationPrice, type Offer, type Side } from "../src/index.js";
import { ada, amount, leverageText, markText, payoutLimits, units, type MarketView, type RunAction } from "./market";
import { Metric } from "./metric";

type TradeTicketProps = {
  view: MarketView;
  offers: Offer[] | null;
  mark: bigint | null;
  lastMark: bigint | null;
  status: string;
  owner?: string;
  busy: boolean;
  enabled: boolean;
  run: RunAction;
  openWallet: () => void;
};

export function TradeTicket({ view, offers, mark, lastMark, status, owner, busy, enabled, run, openWallet }: TradeTicketProps) {
  const [side, setSide] = useState<Side>("long");
  const [sizeInput, setSize] = useState("");
  const [marginInput, setMargin] = useState("");
  const [selectedLeverage, setLeverage] = useState(1);
  const [manualSize, setManualSize] = useState(false);
  const { usd } = view;
  const maxLeverage = usd?.maxLeverage ?? 10;
  const leverage = Math.min(selectedLeverage, maxLeverage);
  const margin = ada(marginInput);
  const sizedMargin = margin === null ? null : margin * BigInt(leverage);
  const size = usd ? sizedMargin : manualSize ? amount(sizeInput, view.decimals)
    : sizedMargin !== null && mark !== null ? sizedMargin * PRICE_SCALE / mark : null;
  const positionValue = size !== null && mark !== null ? size * mark : null;
  const notional = positionValue === null ? null : positionValue / PRICE_SCALE;
  const matching = offers?.filter(({ reserve }) => usd
    ? size !== null && size <= reserve
    : positionValue !== null && positionValue >= PRICE_SCALE && positionValue <= reserve * PRICE_SCALE);
  const quote = matching?.find((offer) => offer.owner !== owner) ?? matching?.[0];
  const preview = size !== null && margin !== null && mark !== null ? { side, size, entryPrice: mark, margin } : null;
  const meetsMaintenance = !usd || leverage * usd.maintenanceBps < 10_000;
  const threshold = preview && usd && meetsMaintenance ? liquidationPrice(preview, usd.maintenanceBps) : null;
  const limits = preview && quote && meetsMaintenance ? payoutLimits({ ...preview, reserve: quote.reserve }, Boolean(usd)) : null;
  const presets = [...new Set([1, 2, 5, maxLeverage])].filter((value) => value <= maxLeverage);

  function chooseLeverage(value: number) {
    setLeverage(value);
    setManualSize(false);
  }

  let tradeReason: string | null = null;
  if (!owner) tradeReason = "Connect wallet to trade";
  else if (!enabled || mark === null) tradeReason = "Waiting for a fresh price";
  else if (margin === null) tradeReason = "Enter a valid margin";
  else if (size === null || (!usd && notional === 0n)) tradeReason = "Enter a valid size";
  else if (!meetsMaintenance) tradeReason = "Lower leverage to meet maintenance";
  else if (offers === null) tradeReason = "Liquidity unavailable";
  else if (!quote) tradeReason = "No LP offer covers this size";

  function open(event: FormEvent) {
    event.preventDefault();
    if (!owner) { openWallet(); return; }
    if (tradeReason || !quote || !size || !margin) return;
    run((market) => market.openPosition(quote, { side, size, margin }), "Position opened");
  }

  return <aside className="order-panel" aria-label="Trade ticket">
    <form className="order-form" onSubmit={open}>
      <div className="side-picker" role="group" aria-label="Position direction">
        <button type="button" className={`long ${side === "long" ? "active" : ""}`} aria-pressed={side === "long"} onClick={() => setSide("long")}>Long</button>
        <button type="button" className={`short ${side === "short" ? "active" : ""}`} aria-pressed={side === "short"} onClick={() => setSide("short")}>Short</button>
      </div>
      <label className="ticket-field">Margin<div><input value={marginInput} onChange={(event) => setMargin(event.target.value)} inputMode="decimal" placeholder="0.00" /><span>ADA</span></div></label>
      <div className="leverage-picker">
        <div className="leverage-label">
          <label htmlFor="trade-leverage">Leverage</label>
          <strong aria-hidden="true">{leverage}×</strong>
        </div>
        <input id="trade-leverage" type="range" min={1} max={maxLeverage} step={1} value={leverage}
          aria-valuetext={`${leverage}×`} disabled={maxLeverage === 1}
          onChange={(event) => chooseLeverage(event.currentTarget.valueAsNumber)} />
        {presets.length > 1 && <div className="leverage-presets" aria-label="Leverage presets">
          {presets.map((value) => <button type="button" key={value} aria-pressed={!manualSize && value === leverage} onClick={() => chooseLeverage(value)}>{value}×</button>)}
        </div>}
      </div>
      {!usd && <label className="ticket-field">Size<div><input value={manualSize ? sizeInput : size === null ? "" : units(size, view.decimals, view.decimals).replaceAll(",", "")}
        onChange={(event) => { setSize(event.target.value); setManualSize(true); }} inputMode="decimal" placeholder="0.00" /><span>{view.base}</span></div></label>}
      <div className="order-details">
        {usd && <Metric label="Position size">{size === null ? "—" : `${units(size)} ADA`}</Metric>}
        {mark === null && lastMark !== null
          ? <Metric label="Last known mark">{markText(lastMark, view.decimals)} {view.quote}<small className="mark-status">{status}</small></Metric>
          : <Metric label="Est. entry price">{mark === null ? "—" : `${markText(mark, view.decimals)} ${view.quote}`}</Metric>}
        <Metric label="Position value">{notional === null ? "—" : `${units(notional)} ${view.quote}`}</Metric>
        {!usd && <Metric label="Entry leverage">{leverageText(size, mark, margin)}</Metric>}
        {usd && <Metric label="Est. liquidation (USD)">{!preview || !meetsMaintenance ? "—" : threshold === null ? "None" : markText(threshold, 6)}</Metric>}
        {quote && <Metric label={quote.owner === owner ? "Your LP offer" : "Matched LP reserve"}>{units(quote.reserve)} ADA</Metric>}
        <Metric label="Max profit">{limits ? `${units(limits.profit)} ADA` : "—"}</Metric>
        <Metric label="Max loss">{limits ? `${units(limits.loss)} ADA` : "—"}</Metric>
      </div>
      <div className="trade-submit">
        <button className="primary-button" disabled={busy || Boolean(owner && tradeReason)}>{busy ? "Transaction in progress…" : tradeReason ?? `Open ${side}`}</button>
      </div>
    </form>
  </aside>;
}
