import { useState, type ReactNode } from "react";
import type { NativeFeedDeployment } from "../src/index.js";
import { exactPrice, markText, priceExponent, priceUnit } from "./market";

export function LoadingValue() {
  return <span className="loading-value" aria-busy="true"><span className="visually-hidden">Loading</span></span>;
}

export function Metric({ label, title, children, loading }: { label: string; title?: string; children: ReactNode; loading?: boolean }) {
  return <div className="metric"><span>{label}</span><strong title={title}>{loading ? <LoadingValue /> : children}</strong></div>;
}

type PriceUnits = Pick<NativeFeedDeployment, "baseSymbol" | "baseDecimals" | "quoteSymbol" | "quoteDecimals">;

export function usePriceDisplay(reference: bigint | undefined, feed?: PriceUnits | null) {
  const [perToken, setPerToken] = useState(false);
  const { baseSymbol = "Collateral", quoteSymbol = "ADA", baseDecimals = 6, quoteDecimals = 6 } = feed ?? {};
  const exponent = Math.min(0, priceExponent(reference, baseDecimals, quoteDecimals));
  const exact = perToken && exponent !== 0;
  const label = priceUnit(baseSymbol, quoteSymbol, exact ? 0 : exponent);
  const action = exact ? `Show ${priceUnit(baseSymbol, quoteSymbol, exponent)}` : `Show exact price per ${baseSymbol}`;
  const unit = exponent === 0 ? <span className="price-unit">{label}</span> :
    <button type="button" className="price-unit" onClick={() => setPerToken(!perToken)}
      title={action} aria-label={`${label}. ${action}`}>
      {label}
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h14l-3.5-3.5M17 14H3l3.5 3.5" /></svg>
    </button>;
  const format = (raw?: bigint | null) => exact && raw != null
    ? exactPrice(raw, baseDecimals, quoteDecimals)
    : markText(raw, baseDecimals, quoteDecimals, exponent);
  return { format, unit, exact, exponent: exact ? 0 : exponent };
}
