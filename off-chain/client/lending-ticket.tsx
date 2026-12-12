import { useEffect, useId, useState, type ReactNode } from "react";
import { LENDING_RISK, collateralValue, maximumDebt, quoteBorrow, quoteSupply, quoteWithdrawal } from "../src/lending-quotes.js";
import { LoadingValue, Metric } from "./metric";
import { ada, amount, units } from "./market";
import { adaText, borrowExample, collateralForDebt, healthFactor, inputUnits, loanToValue, type TicketProps } from "./lending-market";

export function AmountField({ label, unit, value, change, max, decimals = 6 }: {
  label: string; unit: string; value: string; change: (value: string) => void; max?: bigint; decimals?: number;
}) {
  const id = useId();
  const invalid = value !== "" && amount(value, decimals) === null;
  return <div className="amount-field">
    <div className="amount-label"><label htmlFor={id}>{label}</label>{max != null && max > 0n &&
      <button className="text-button" type="button" aria-label={`Max ${label.toLowerCase()}`}
        onClick={() => change(inputUnits(max, decimals))}>Max</button>}</div>
    <div className="amount-input"><input id={id} value={value} onChange={event => change(event.target.value)}
      aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : undefined}
      inputMode={decimals ? "decimal" : "numeric"} autoComplete="off" placeholder="0" /><strong>{unit || <LoadingValue />}</strong></div>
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
  const { pool, poolLoading, balances, walletError } = props.view;
  const blocked = !pool ? (poolLoading ? "Loading lending market…" : "Lending pool unavailable")
    : !balances ? walletError ?? "Checking wallet balance" : reason;
  return <>
    {blocked && <p className="action-note" role="status">{blocked}</p>}
    <button className="primary-button" type="submit" disabled={props.busy || !!blocked}>{props.busy ? "Transaction pending" : `${action} ADA`}</button>
  </>;
}

function WalletBalance({ view, collateral = false }: Pick<TicketProps, "view"> & { collateral?: boolean }) {
  if (!view.balances) return null;
  const preprod = view.config?.network === "preprod";
  return <p className="field-note">Wallet balance {collateral
    ? `${units(view.balances.collateral, view.decimals)} ${view.token}` : adaText(view.balances.lovelace)}
    {preprod && collateral && view.token === "tMIN" && view.balances.collateral === 0n &&
      <> · <a href="https://testnet-preprod.minswap.org/" target="_blank" rel="noreferrer">Get tMIN ↗</a></>}
    {preprod && view.balances.lovelace === 0n &&
      <> · <a href="https://docs.cardano.org/cardano-testnets/tools/faucet" target="_blank" rel="noreferrer">Get test ADA ↗</a></>}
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
      <Metric label="Max LTV" title="Maximum loan to value">{LENDING_RISK.maxLtvBps / 100}%</Metric>
      <Metric label="Liquidation threshold">{LENDING_RISK.liquidationLtvBps / 100}%</Metric>
      <Metric label="Liquidation bonus">{LENDING_RISK.liquidationBonusBps / 100}%</Metric>
      <Metric label="Origination fee">{LENDING_RISK.originationFeeBps / 100}%</Metric>
    </div>
  </section>;
}

const emptyBorrow = { qty: "", debtInput: "" };

export function BorrowTicket(props: TicketProps & { preview: boolean; children: ReactNode }) {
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
  const layout = (ticket: ReactNode) => <div className="lending-columns borrow-columns">
    {ticket}
    <div className="panel-stack">
      {props.children}
      <LoanTerms collateral={qtyValue} debt={debt} price={reference} />
    </div>
  </div>;
  if (!inputs) {
    const waiting = view.poolLoading || view.status === "loading" || view.status === "checking";
    return layout(<section className="lending-ticket">
      {heading}
      <p className="field-note" role="status">{waiting ? "Loading price and liquidity…"
        : !view.price ? "Waiting for a fresh collateral price."
        : !view.pool ? "Waiting for the lending pool." : "Waiting for available ADA in the pool."}</p>
    </section>);
  }
  const update = preview ? setEdits : setDraft;
  const value = qtyValue && reference ? collateralValue(qtyValue, reference) : null;
  const limit = qtyValue && reference ? maximumDebt(qtyValue, reference) : null;
  const available = limit == null || !view.pool || !view.price ? undefined : limit < view.pool.cash ? limit : view.pool.cash;
  const pool = view.pool ?? view.lastPool;
  const quote = debt ? quoteBorrow(debt) : null;
  const reason = !view.price ? reference ? "Last TWAP shown. Borrowing paused." : "Borrowing requires a fresh collateral price."
    : qtyValue == null || debt == null ? "Enter collateral and a borrow amount."
    : view.balances && qtyValue > view.balances.collateral ? "Insufficient collateral in your wallet."
    : view.balances && view.balances.lovelace < LENDING_RISK.loanRent ? "Insufficient ADA for the refundable loan deposit."
    : !quote || quote.received <= 0n ? "The borrow amount must cover the origination fee."
    : limit !== null && debt > limit
      ? `${adaText(debt)} requires at least ${units(collateralForDebt(debt, view.price), view.decimals, view.decimals)} ${view.token} at the current price.`
    : view.pool && debt > view.pool.cash ? "Borrow amount exceeds available liquidity." : undefined;
  return layout(<form className="lending-ticket" onSubmit={async event => {
    event.preventDefault();
    if (preview || !session || busy || reason || !qtyValue || !debt || !view.price || !view.pool || !view.balances) return;
    if (await submit(market => market.borrow(debt, qtyValue), "Loan opened")) setDraft(emptyBorrow);
  }}>
    {heading}
    <AmountField label="Collateral" unit={view.feed ? view.token : view.config || view.configError ? "—" : ""} change={qty => update({ qty, debtInput })}
      value={qty} decimals={view.decimals} max={view.balances?.collateral} />
    <WalletBalance view={view} collateral />
    <AmountField label="Borrow amount" unit="ADA" change={debtInput => update({ qty, debtInput })} value={debtInput} max={available} />
    <div className="ticket-preview" data-quoted={!!quote}>
      <Metric label={pool && !view.pool ? "Last known liquidity" : "Available liquidity"} loading={!pool && view.poolLoading}>{pool ? adaText(pool.cash) : "Unavailable"}</Metric>
      {qtyValue && reference && <>
        <Metric label="Collateral value">{adaText(value)}</Metric>
        <Metric label={view.price ? "Borrow limit" : "Last borrow limit"}>{adaText(limit)}</Metric>
      </>}
      {debt && !qtyValue && view.price && <Metric label="Min. collateral">
        {units(collateralForDebt(debt, view.price), view.decimals, view.decimals)} {view.token}
      </Metric>}
      <Metric label="Refundable deposit">{adaText(LENDING_RISK.loanRent)}</Metric>
      {quote && <>
        <Metric label="Origination fee">{adaText(quote.fee)}</Metric>
        <Metric label="You receive">{adaText(quote.received)}</Metric>
      </>}
    </div>
    {preview ? <p role="status" className={reason || !view.pool ? "action-note" : "preview-result"}>
      {reason ?? (!view.pool ? "Lending pool unavailable." : "Within the current borrowing limit.")}
    </p> : <Action props={props} reason={session || (qtyValue && (debt || !view.price)) ? reason : undefined} action="Borrow" />}
  </form>);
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
