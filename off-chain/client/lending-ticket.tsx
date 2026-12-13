import { useEffect, useId, useState, type ReactNode } from "react";
import { LENDING_RISK, collateralValue, quoteSupply, quoteWithdrawal } from "../src/lending-quotes.js";
import { LoadingValue, Metric } from "./metric";
import { ada, amount, units } from "./market";
import type { NativePair } from "./feed-requests";
import {
  adaText, borrowCapacity, borrowExample, borrowPortion, collateralForDebt, healthFactor,
  inputUnits, loanToValue, type TicketProps,
} from "./lending-market";

type SelectMarket = (pair: NativePair) => void;

export function CollateralPicker({ view, onSelect, disabled, pool = false }: {
  view: Pick<TicketProps["view"], "pair" | "token" | "config">; onSelect: SelectMarket; disabled: boolean; pool?: boolean;
}) {
  if (view.config && view.config.network !== "preprod") return <strong>{view.token}</strong>;
  return <span className="collateral-picker">
    <select aria-label={pool ? "Collateral pool" : "Collateral asset"} value={view.pair} disabled={disabled}
      onChange={event => {
        const id = event.target.value;
        if (id === "" || id === "tusdm-ada" || (!pool && id === "usdcx-ada-v2")) onSelect(id);
      }}>
      <option value="">{pool ? "tMIN pool" : "tMIN"}</option>
      <option value="tusdm-ada">{pool ? "tUSDM pool" : "tUSDM"}</option>
      {!pool && <option value="usdcx-ada-v2">USDCx</option>}
    </select>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </span>;
}

function CollateralBalance({ balance, unit, decimals, onMax }: {
  balance: bigint; unit: string; decimals: number; onMax?: () => void;
}) {
  const exact = units(balance, decimals, decimals);
  const whole = balance / 10n ** BigInt(decimals);
  const display = whole >= 1_000_000n ? new Intl.NumberFormat("en-US", {
    notation: "compact", maximumFractionDigits: 2,
  }).format(whole) : exact;
  const title = `Wallet balance: ${exact} ${unit}`;
  const content = <>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7V5l14-3v5M4 7h17v14H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2M21 11h-5a3 3 0 0 0 0 6h5" />
    </svg>
    <span>{display}</span>
  </>;
  return balance > 0n && onMax
    ? <button className="asset-balance" type="button" title={title} aria-label={`Use max collateral. ${title}`} onClick={onMax}>{content}</button>
    : <span className="asset-balance" title={title} aria-label={title}>{content}</span>;
}

export function AmountField({ label, unit, value, change, max, decimals = 6, selector }: {
  label: string; unit: string; value: string; change: (value: string) => void; max?: bigint; decimals?: number;
  selector?: ReactNode;
}) {
  const id = useId();
  const invalid = value !== "" && amount(value, decimals) === null;
  return <div className="amount-field">
    <div className="amount-label"><label htmlFor={id}>{label}</label>
      {selector && max != null
        ? <CollateralBalance balance={max} unit={unit} decimals={decimals} onMax={() => change(inputUnits(max, decimals))} />
        : max != null && max > 0n && <button className="text-button" type="button" aria-label={`Max ${label.toLowerCase()}`}
          onClick={() => change(inputUnits(max, decimals))}>Max</button>}
    </div>
    <div className="amount-input"><input id={id} value={value} onChange={event => change(event.target.value)}
      aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : undefined}
      inputMode={decimals ? "decimal" : "numeric"} autoComplete="off" placeholder="0" />
      {selector ?? <strong>{unit || <LoadingValue />}</strong>}
    </div>
    {invalid && <p id={`${id}-error`} className="field-note risk-text" role="status">
      {decimals ? `Enter a positive amount with up to ${decimals} decimal places.` : `Enter a positive whole number of ${unit}.`}
    </p>}
  </div>;
}

function Action({ props, reason, action }: { props: TicketProps; reason?: string; action: "Borrow" | "Supply" | "Withdraw" }) {
  if (!props.session) return <>
    {reason && <p className="action-note" role="status">{reason}</p>}
    <button className="primary-button" type="button" disabled={props.busy} aria-haspopup="dialog" onClick={props.connect}>
      Connect to {action.toLowerCase()}
    </button>
  </>;
  const { pool, poolLoading, balances, walletError, status } = props.view;
  const pending = poolLoading || (pool && !balances && !walletError) ||
    (action === "Borrow" && (status === "loading" || status === "checking"));
  const blocked = pending ? <LoadingValue /> : !pool ? "Lending pool unavailable" : walletError ? null : reason;
  return <>
    {blocked && <p className="action-note" role="status">{blocked}</p>}
    <button className="primary-button" type="submit" disabled={props.busy || !!blocked || !!walletError || !balances}>{props.busy ? "Transaction pending" : `${action} ADA`}</button>
  </>;
}

function WalletBalance({ view, collateral = false }: Pick<TicketProps, "view"> & { collateral?: boolean }) {
  if (!view.balances) return null;
  const preprod = view.config?.network === "preprod";
  const asset = preprod && collateral && view.balances.collateral === 0n && view.feed?.source.base;
  const faucet = preprod && view.balances.lovelace === 0n;
  if (collateral && !asset && !faucet) return null;
  return <p className="field-note">
    {!collateral && <>Wallet balance {adaText(view.balances.lovelace)}</>}
    {asset && <a href={`https://testnet-preprod.minswap.org/swap?cA=&tA=&cB=${asset.policyId}&tB=${asset.tokenName}`}
      target="_blank" rel="noreferrer">Get {view.token} ↗</a>}
    {faucet && <>
      {(!collateral || asset) && " · "}
      <a href="https://docs.cardano.org/cardano-testnets/tools/faucet" target="_blank" rel="noreferrer">Get test ADA ↗</a>
    </>}
  </p>;
}

function LoanTerms({ collateral, debt, price }: {
  collateral: bigint | null; debt: bigint | null; price: bigint | null;
}) {
  return <section className="panel"><div className="section-heading"><h2>Loan terms</h2></div>
    {collateral && debt && price && <div className="loan-health">
      <Metric label="Loan to value">{loanToValue(collateral, price, debt)}</Metric>
      <Metric label="Health factor">{healthFactor(collateral, price, debt)}</Metric>
    </div>}
    <div className="detail-rows">
      <Metric label="Loan duration">No fixed term</Metric>
      <Metric label="Annual interest">0%</Metric>
      <Metric label="One-time origination fee">{LENDING_RISK.originationFeeBps / 100}%</Metric>
      <Metric label="Max LTV" title="Maximum loan to value">{LENDING_RISK.maxLtvBps / 100}%</Metric>
      <Metric label="Liquidation threshold">{LENDING_RISK.liquidationLtvBps / 100}%</Metric>
      <Metric label="Liquidation bonus">{LENDING_RISK.liquidationBonusBps / 100}%</Metric>
    </div>
  </section>;
}

function LoanAmount({ maximum, value, change }: {
  maximum: bigint; value: string; change: (amount: string) => void;
}) {
  const principal = ada(value);
  return <div className="loan-amount">
    <div className="loan-presets" role="group" aria-label="Share of max borrowable">
      {([25, 50, 75, 100] as const).map(percent => {
        const portion = borrowPortion(maximum, percent);
        return <button key={percent} type="button" disabled={!portion} aria-pressed={!!portion && principal === portion}
          onClick={() => portion && change(inputUnits(portion))}>{percent === 100 ? "Max" : `${percent}%`}</button>;
      })}
    </div>
    <AmountField label="Borrow amount" unit="ADA" value={value} change={change} />
  </div>;
}

const emptyBorrow = { qty: "", debtInput: "" };

export function CollateralPreview({ view, onSelect, children }: Pick<TicketProps, "view"> & {
  onSelect: SelectMarket; children: ReactNode;
}) {
  const pending = view.status === "loading" || view.status === "checking";
  return <div className="lending-columns borrow-columns collateral-preview">
    <section className="lending-ticket">
      <h2>New loan</h2>
      <div className="amount-field">
        <div className="amount-label">Collateral
          {view.balances && <CollateralBalance balance={view.balances.collateral} unit={view.token} decimals={view.decimals} />}
        </div>
        <div className="amount-input">
          {pending ? <LoadingValue /> : "—"}
          <CollateralPicker view={view} onSelect={onSelect} disabled={false} />
        </div>
      </div>
      {(pending || view.status === "suspended") && <p className="action-note" role="status">
        {pending ? <LoadingValue /> : "Borrowing is not available. The oracle feed is suspended."}
      </p>}
      <button className="primary-button" disabled>Borrow ADA</button>
    </section>
    {children}
  </div>;
}

export function BorrowTicket(props: TicketProps & { preview: boolean; children: ReactNode; onSelect: SelectMarket }) {
  const { view, submit, busy, session, preview } = props;
  const [draft, setDraft] = useState(emptyBorrow);
  const [edits, setEdits] = useState<typeof emptyBorrow | null>(null);
  const [market, setMarket] = useState(view.marketKey);
  if (market !== view.marketKey) {
    setMarket(view.marketKey);
    if (market) {
      setDraft(emptyBorrow);
      setEdits(null);
    }
  }
  const example = preview ? edits ?? borrowExample(view.price, view.pool?.cash, view.decimals) : null;
  useEffect(() => { if (example !== edits) setEdits(example); }, [example, edits]);
  const inputs = preview ? example : draft;
  const heading = <div className="ticket-heading">
    <h2>{preview ? "Loan preview" : "New loan"}</h2>
    {!session && <a className="text-button" href={preview ? "#borrow" : "#preview"}>
      {preview ? "Exit example" : "Try example"}
    </a>}
  </div>;
  const { qty, debtInput } = inputs ?? emptyBorrow;
  const qtyValue = amount(qty, view.decimals);
  const debt = ada(debtInput);
  const reference = view.price ?? view.reading?.twap ?? null;
  const update = preview ? setEdits : setDraft;
  const pool = view.pool ?? view.lastPool;
  const waiting = view.poolLoading || view.status === "loading" || view.status === "checking";
  const current = !!view.price && !!view.pool;
  const capacity = borrowCapacity(qtyValue ?? 0n, reference, pool?.cash, debt);
  const maximum = current ? capacity?.maximum ?? 0n : 0n;
  const quote = capacity?.quote;
  const requirement = (requested: bigint, price: bigint) => {
    const minimum = collateralForDebt(requested, price);
    return `${adaText(requested)} requires at least ${units(minimum, view.decimals, view.decimals)} ${view.token}.`;
  };

  function borrowIssue() {
    if (!view.price) return reference ? "Last TWAP shown. Borrowing paused." : "Borrowing requires a fresh collateral price.";
    if (!view.pool) return "Lending pool unavailable.";
    const cash = view.pool.cash;
    if (!cash) return "No ADA is available in the pool.";
    if (!inputs) return "Too little liquidity for the example.";
    if (debt && debt > cash) return "Borrow amount exceeds available liquidity.";
    if (!qtyValue) return "Enter your collateral.";
    if (!maximum) {
      if (capacity?.poolLimited) return "Too little ADA is available to cover the fee.";
      return requirement(debt ?? (cash < 1_000_000n ? cash : 1_000_000n), view.price);
    }
    if (view.balances && qtyValue > view.balances.collateral) return "Insufficient collateral in your wallet.";
    if (view.balances && view.balances.lovelace < LENDING_RISK.loanRent) return "Insufficient ADA for the refundable loan deposit.";
    if (!debt) return "Choose how much to borrow.";
    if (debt > maximum) return requirement(debt, view.price);
    if (!quote) return "The borrow amount must cover the origination fee.";
  }

  const reason = borrowIssue();
  const showReason = session || (!waiting && qtyValue && (debt || !maximum));
  const selector = <CollateralPicker view={view} disabled={busy} onSelect={props.onSelect} />;
  const ticket = <form className="lending-ticket" onSubmit={async event => {
    event.preventDefault();
    if (preview || !session || busy || reason || !current || !quote || !qtyValue || !debt || !view.balances) return;
    if (await submit(market => market.borrow(debt, qtyValue), "Loan opened")) setDraft(emptyBorrow);
  }}>
    {heading}
    {inputs ? <AmountField label="Collateral" unit={view.token} selector={selector}
      change={qty => update({ qty, debtInput })} value={qty} decimals={view.decimals} max={view.balances?.collateral} />
      : <div className="amount-field"><div className="amount-label">Collateral</div>
        <div className="amount-input">{waiting ? <LoadingValue /> : "—"}{selector}</div></div>}
    <WalletBalance view={view} collateral />
    <div className="borrow-quote" aria-live="polite" aria-atomic="true">
      <span>{!current && capacity && qtyValue ? "Last borrow limit" : "Max borrowable"}</span>
      <strong data-active={maximum > 0n}>
        {waiting && (!capacity || !inputs) ? <LoadingValue />
          : !capacity || !inputs ? "Unavailable" : !qtyValue && qty ? "—" : adaText(capacity.maximum)}
      </strong>
      {qtyValue && capacity?.poolLimited && capacity.maximum > 0n && <span>Limited by pool liquidity</span>}
    </div>
    {(maximum > 0n || debtInput !== "") && <LoanAmount maximum={maximum} value={debtInput}
      change={debtInput => update({ qty, debtInput })} />}
    <div className="ticket-preview" data-quoted={!!quote && current && !reason}>
      {qtyValue && reference
        ? <Metric label="Collateral value">{adaText(collateralValue(qtyValue, reference))}</Metric>
        : <Metric label={pool && !view.pool ? "Last known liquidity" : "Available liquidity"} loading={!pool && view.poolLoading}>
          {pool ? adaText(pool.cash) : "Unavailable"}
        </Metric>}
      {debt && !qtyValue && view.price && <Metric label="Min. collateral">
        {units(collateralForDebt(debt, view.price), view.decimals, view.decimals)} {view.token}
      </Metric>}
      <Metric label="Refundable deposit">{adaText(LENDING_RISK.loanRent)}</Metric>
      {quote && <>
        <Metric label="Origination fee">{adaText(quote.fee)}</Metric>
        <Metric label={current ? "You receive" : "Est. proceeds"}>{adaText(quote.received)}</Metric>
        <Metric label="You repay">{adaText(debt)}</Metric>
      </>}
    </div>
    {preview ? <p role="status" className={reason ? "action-note" : "preview-result"}>
      {waiting ? <LoadingValue /> : reason ?? "Within the current borrowing limit."}
    </p> : <Action props={props} reason={showReason ? reason : undefined} action="Borrow" />}
  </form>;
  return <div className="lending-columns borrow-columns">
    {ticket}
    <div className="panel-stack">
      {props.children}
      <LoanTerms collateral={qtyValue} debt={debt} price={reference} />
    </div>
  </div>;
}

export function SupplyTicket(props: TicketProps) {
  const { view, submit, session, busy } = props;
  const [mode, setMode] = useState("supply");
  const [input, setInput] = useState("");
  const [selected, setSelected] = useState("");
  const mine = view.receipts?.filter(receipt => view.ownerKeys.has(receipt.lender)) ?? [];
  const withdrawing = mode === "withdraw";
  useEffect(() => {
    setSelected("");
    if (withdrawing) setInput("");
  }, [session?.paymentKey, withdrawing]);
  const firstId = mine[0]?.id.toString();
  useEffect(() => { if (!selected && firstId !== undefined) setSelected(firstId); }, [selected, firstId]);
  const receipt = mine.find(item => item.id.toString() === selected);
  const pool = view.pool;
  const displayPool = pool ?? view.lastPool;
  const quantity = ada(input);
  const assets = pool ? pool.cash + pool.debt : 0n;
  const cashShares = pool && assets > 0n ? ((pool.cash + 1n) * pool.shares - 1n) / assets : receipt?.shares;
  const max = receipt && cashShares !== undefined ? (receipt.shares < cashShares ? receipt.shares : cashShares) : undefined;
  const redemption = withdrawing && pool && quantity && receipt && quantity <= receipt.shares ? quoteWithdrawal(pool, quantity) : null;
  const minted = !withdrawing && pool && quantity ? quoteSupply(pool, quantity) : null;
  const reason = withdrawing ? !receipt ? mine.length ? "Select a supply receipt." : "No supply receipts in this wallet."
    : !quantity ? "Enter the number of shares to redeem."
    : quantity > receipt.shares ? "The amount exceeds this receipt’s shares."
    : redemption === 0n && quantity < receipt.shares ? "Redeem the full receipt to recover its deposit."
    : pool && redemption != null && redemption > pool.cash ? "There is not enough available ADA for this withdrawal." : undefined
    : !quantity ? "Enter an amount to supply." : !minted ? "This deposit would mint no shares."
    : view.balances && quantity + LENDING_RISK.receiptRent > view.balances.lovelace ? "Insufficient ADA for the deposit and receipt." : undefined;
  return <form className="lending-ticket" onSubmit={async event => {
    event.preventDefault();
    if (!quantity || !session || busy || reason || !pool || !view.balances) return;
    if (withdrawing && !receipt) return;
    const confirmed = withdrawing && receipt
      ? await submit(market => market.withdraw(receipt, quantity), "Withdrawal confirmed")
      : await submit(market => market.supply(quantity), "Supply confirmed");
    if (confirmed) { setInput(""); setSelected(""); }
  }}>
    <div className="ticket-tabs" role="group" aria-label="Supply action">{["supply", "withdraw"].map(action =>
      <button key={action} type="button" aria-pressed={mode === action} onClick={() => {
        if (mode !== action) { setMode(action); setInput(""); }
      }}>
        {action === "supply" ? "Supply" : "Withdraw"}</button>)}</div>
    {withdrawing && mine.length > 0 && <label className="select-field">Receipt<select aria-label="Receipt" value={receipt?.id.toString() ?? ""} onChange={event => { setSelected(event.target.value); setInput(""); }}>
      {!receipt && <option value="">Select a receipt</option>}
      {mine.map(item => <option key={item.id.toString()} value={item.id.toString()}>#{item.id.toString()} · {units(item.shares)} shares</option>)}</select></label>}
    <AmountField label={withdrawing ? "Shares to redeem" : "Supply amount"} unit={withdrawing ? "shares" : "ADA"}
      value={input} change={setInput} max={withdrawing ? max : undefined} />
    <WalletBalance view={view} />
    <div className="ticket-preview">
      <Metric label={displayPool && !pool ? "Last known liquidity" : "Available liquidity"} loading={!displayPool && view.poolLoading}>
        {adaText(displayPool?.cash)}
      </Metric>
      {withdrawing ? <>
        {receipt && <Metric label="Receipt shares">{units(receipt.shares)}</Metric>}
        {receipt && quantity && <Metric label="Withdrawal value" loading={view.poolLoading}>{adaText(redemption)}</Metric>}
        {receipt && quantity === receipt.shares && <Metric label="Receipt deposit returned">{adaText(LENDING_RISK.receiptRent)}</Metric>}
      </> : <>
        {quantity && <Metric label="Shares received" loading={view.poolLoading}>{minted == null ? "—" : units(minted)}</Metric>}
        <Metric label="Refundable receipt deposit">{adaText(LENDING_RISK.receiptRent)}</Metric>
      </>}
    </div>
    <Action props={props} reason={session || (!withdrawing && quantity && pool) ? reason : undefined} action={withdrawing ? "Withdraw" : "Supply"} />
  </form>;
}
