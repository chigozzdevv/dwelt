import { useState } from "react";
import type { LendingLoan } from "../src/lending.js";
import { maximumDebt, quoteLiquidation } from "../src/lending-quotes.js";
import { ada, amount, explorer, shorten, units } from "./market";
import { adaText, healthFactor, loanToValue, type LendingView, type TicketProps } from "./lending-market";
import { AmountField } from "./lending-ticket";
import { LoadingValue } from "./metric";

type LoanAction = "repay" | "add" | "withdraw";
const actions: Record<LoanAction, string> = { repay: "Repay", add: "Add collateral", withdraw: "Withdraw collateral" };

function withdrawable(loan: LendingLoan, price: bigint) {
  let low = 0n;
  let high = loan.collateral;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (maximumDebt(loan.collateral - middle, price) >= loan.debt) low = middle;
    else high = middle - 1n;
  }
  return low;
}

function ManageLoan({ loan, view, busy, submit }: TicketProps & { loan: LendingLoan }) {
  const [action, setAction] = useState<LoanAction>("repay");
  const [input, setInput] = useState("");
  const repaying = action === "repay";
  const limit = repaying ? loan.debt : action === "add" ? view.balances?.collateral
    : view.price ? withdrawable(loan, view.price) : undefined;
  const value = repaying ? ada(input) : amount(input, view.decimals);
  const err = !view.balances ? "Checking wallet balance" : action === "withdraw" && !view.price ? "Withdrawal requires a fresh collateral price."
    : value && limit !== undefined && value > limit ? "Amount exceeds the available limit."
    : repaying && value && value > view.balances.lovelace ? "Insufficient ADA in your wallet." : undefined;
  return <form className="loan-editor" onSubmit={async event => {
    event.preventDefault();
    if (!value || err || busy || !view.pool) return;
    const confirmed = repaying
      ? await submit(market => market.repay(loan, value), value === loan.debt ? "Loan repaid and collateral returned" : "Repayment confirmed")
      : await submit(market => market.adjustCollateral(loan, action === "add" ? value : -value), action === "add" ? "Collateral added" : "Collateral withdrawn");
    if (confirmed) setInput("");
  }}>
    <div className="loan-action-tabs" role="group" aria-label="Manage loan">{(Object.keys(actions) as LoanAction[]).map(item =>
      <button key={item} type="button" aria-pressed={action === item} onClick={() => {
        if (action !== item) { setAction(item); setInput(""); }
      }}>{actions[item]}</button>)}</div>
    <AmountField label={repaying ? "Repayment amount" : "Collateral amount"} unit={repaying ? "ADA" : view.token}
      value={input} change={setInput} max={limit} decimals={repaying ? 6 : view.decimals} />
    {err && <p className="action-note">{err}</p>}
    <button className="primary-button" disabled={busy || !value || !!err || !view.pool}>
      {repaying && value === loan.debt ? "Repay in full" : actions[action]}</button>
  </form>;
}

type LoanView = Pick<LendingView, "config" | "loans" | "pool" | "price" | "decimals" | "token">;

function LoanMetrics({ loan, view }: { loan: LendingLoan; view: LoanView }) {
  const price = view.pool && view.price;
  return <>
    <div><dt>Debt</dt><dd>{adaText(loan.debt)}</dd></div>
    <div><dt>Collateral</dt><dd>{units(loan.collateral, view.decimals)} {view.token}</dd></div>
    <div><dt>Loan to value</dt><dd>{price ? loanToValue(loan.collateral, price, loan.debt) : "—"}</dd></div>
    <div><dt>Health factor</dt><dd>{price ? healthFactor(loan.collateral, price, loan.debt) : "—"}</dd></div>
  </>;
}

export function MarketLoans({ view }: { view: LoanView }) {
  if (!view.loans?.length) return null;
  return <section className="panel loan-list market-loans" aria-labelledby="market-loans">
    <h2 id="market-loans">{view.pool ? "Open loans" : "Last known loans"}</h2>
    {view.loans.map(loan => {
      const url = explorer(view.config?.network, loan.utxo.input.txHash);
      const label = `Loan #${loan.id}`;
      return <article className="loan-entry" key={loan.id.toString()}>
        {url ? <a href={url} target="_blank" rel="noreferrer" aria-label={`${label} on Cardanoscan`}>{label} ↗</a> : <strong>{label}</strong>}
        <dl className="loan-metrics"><LoanMetrics loan={loan} view={view} /></dl>
      </article>;
    })}
  </section>;
}

export function LoanList(props: TicketProps) {
  const { view, session, submit, connect, busy } = props;
  const [publicView, setPublic] = useState(false);
  const [expanded, setExpanded] = useState<bigint>();
  const mine = view.balances && view.loans?.filter(loan => view.ownerKeys.has(loan.borrower));
  const eligible = view.price ? view.loans?.filter(loan => quoteLiquidation(loan, view.price!).eligible) : undefined;
  const rows = publicView ? eligible : mine;
  return <section className="loan-list panel">
    <div className="panel-tabs" role="group" aria-label="Loan view">
      <button type="button" aria-pressed={!publicView} onClick={() => setPublic(false)}>Your loans{session && mine ? ` (${mine.length})` : ""}</button>
      <button type="button" aria-pressed={publicView} onClick={() => setPublic(true)}>Liquidations{eligible ? ` (${eligible.length})` : ""}</button>
    </div>
    {!rows?.length ? <p className="empty-panel">
      {view.poolLoading ? <LoadingValue />
        : !publicView && !session ? "Connect your wallet to view your loans."
        : !view.pool ? "Loan data unavailable."
        : !publicView && !view.balances ? view.walletError ? "Waiting for your wallet." : <LoadingValue />
        : publicView && (view.status === "loading" || view.status === "checking") ? <LoadingValue />
        : publicView && !view.price ? "Liquidations require a fresh collateral price." : publicView ? "No loans eligible for liquidation." : "No open loans."}
    </p> : rows.map(loan => {
      const liquidation = view.price ? quoteLiquidation(loan, view.price) : null;
      const open = expanded === loan.id;
      return <article className="loan-entry" key={loan.id.toString()}>
        <div className="loan-line"><strong>Loan #{loan.id.toString()}</strong>{publicView && <span>{shorten(loan.borrower)}</span>}
          <span className={liquidation?.eligible ? "risk-text" : "muted"}>{!view.price ? "Price unavailable" : liquidation?.eligible ? "Liquidatable" : "Active"}</span></div>
        <dl className="loan-metrics">
          <LoanMetrics loan={loan} view={view} />
          {publicView && liquidation && <>
            <div><dt>Repay to liquidate</dt><dd>{adaText(liquidation.recovery)}</dd></div>
            <div><dt>Collateral received</dt><dd>{units(liquidation.seized, view.decimals)} {view.token}</dd></div>
          </>}
        </dl>
        {publicView ? <button type="button" className="secondary-button" disabled={busy || !view.pool || !liquidation?.eligible || !!session && (!view.balances || view.balances.lovelace < liquidation.recovery)}
          onClick={() => session ? submit(market => market.liquidate(loan), "Liquidation confirmed") : connect()}>
          {session ? "Liquidate" : "Connect wallet to liquidate"}</button> : <>
          <button type="button" className="secondary-button" aria-expanded={open} onClick={() => setExpanded(open ? undefined : loan.id)}>{open ? "Done" : "Manage loan"}</button>
          {open && <ManageLoan {...props} loan={loan} />}
        </>}
      </article>;
    })}
  </section>;
}
