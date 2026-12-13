import type { BuiltTx } from "@meshsdk/core";
import type { Connection } from "./lending-client";
import { persistPending, type PendingTx } from "./lending-market";
import { walletMessage } from "./wallet";

export type Notice = { label: string; hash?: string; error?: boolean };
type Request = Omit<PendingTx, "hash" | "until">;
type Notify = (notice: Notice) => void;

const expired = "Transaction expired before submission. Review the updated amounts and try again.";

function codeOf(error: unknown) {
  return (error as { code?: unknown })?.code;
}

function reason(error: unknown) {
  const failure = error as { cause?: unknown; message?: unknown; info?: unknown };
  const cause = failure?.cause as { message?: unknown; info?: unknown; data?: { message?: unknown } };
  return [error, failure?.message, failure?.info, cause, cause?.message, cause?.info, cause?.data?.message]
    .filter(value => typeof value === "string").join(" ");
}

function buildMessage(error: unknown) {
  const code = codeOf(error);
  const text = reason(error);
  if (code === "INSUFFICIENT_COLLATERAL" || code === "INVALID_COLLATERAL") {
    return "Your wallet needs ADA for Cardano script collateral. Check your wallet’s collateral settings.";
  }
  if (code === "INSUFFICIENT_FUNDS") return "Check your token balance and leave enough ADA for deposits and fees.";
  if (/fresh trading price|feed NFT|TWAP/i.test(text)) return "Waiting for a fresh price. Please try again shortly.";
  if (/full slot|eligible slot/i.test(text)) return "No time left to sign. Try again after the next update.";
  if (/loan-to-value|borrow limit/i.test(text)) return "This amount exceeds the current borrowing limit.";
  if (/available ADA/i.test(text)) return "The pool has less ADA available. Choose a smaller amount.";
  if (/liquidation threshold/i.test(text)) return "This loan is no longer eligible for liquidation.";
  if (/outstanding debt/i.test(text)) return "The repayment exceeds the remaining debt.";
  if (/already spent|badinputs|closed or not yet indexed|lending pool|lending snapshot/i.test(text)) {
    return "The lending position changed. Review the latest balances and try again.";
  }
  if (code === -4 || code === -3 || code === "SIGNER_FAILED") return walletMessage(error, true);
  return "Couldn’t prepare this transaction. Check your wallet and balances, then try again.";
}

function submissionError(error: unknown) {
  const code = codeOf(error);
  if (code === "MISSING_SIGNATURES") return walletMessage(error, true);
  if (code === "MISSING_SUBMITTER") return "Couldn’t reach Cardano. Nothing was submitted.";
  if (code !== "REJECTED") return;
  const text = reason(error);
  if (/OutsideValidityInterval|ExpiredUTxO/i.test(text)) return "The transaction is outside its signing window. Check your device clock and try again.";
  if (/MissingVKeyWitnesses|InvalidWitnesses/i.test(text)) return "Cardano rejected the signature. Reconnect your wallet and try again.";
  if (/InsufficientCollateral|NoCollateralInputs|CollateralContainsNonADA/i.test(text)) return "Check your wallet’s ADA collateral settings and try again.";
  if (/FeeTooSmallUTxO/i.test(text)) return "Cardano rejected the network fee. Review the updated quote and try again.";
  if (/ValidationTagMismatch|ScriptWitnessNotValidating/i.test(text)) return "Cardano rejected the contract checks. Review the updated loan and pool balances.";
}

function evaluationError(error: unknown, tx: BuiltTx) {
  const text = reason(error);
  if (/Unknown transaction input|BadInputs|UnknownTxIn|already spent/i.test(text)) {
    if (tx.referenceInputs.some(ref => text.includes(ref.txHash))) {
      return "The oracle updated during approval. Review the new quote and try again.";
    }
    return "The pool or wallet balance changed. Review the updated amounts and try again.";
  }
  if (/ScriptFailures|ValidationTagMismatch/i.test(text)) return "Contract checks failed. Review the updated amounts and try again.";
  return "Couldn’t verify this transaction. Nothing was submitted.";
}

export async function sendLendingTx(
  provider: Pick<Connection["provider"], "evaluateTx">, build: () => Promise<BuiltTx>, request: Request, notify: Notify,
): Promise<PendingTx | null> {
  function stop(label: string) {
    notify({ label, error: true });
    return null;
  }
  notify({ label: "Preparing transaction" });
  let tx: BuiltTx;
  try {
    tx = await build();
  } catch (error) {
    return stop(buildMessage(error));
  }
  const until = tx.validity?.until;
  if (!until || !Number.isSafeInteger(until)) return stop("Couldn’t verify transaction expiry. Nothing was submitted.");
  const remaining = () => until - Date.now();
  if (remaining() <= 0) return stop(expired);
  notify({ label: "Approve in your wallet" });
  try {
    await tx.sign({ partial: false, signal: AbortSignal.timeout(Math.max(0, remaining())) });
  } catch (error) {
    return stop(remaining() <= 0 ? expired : walletMessage(error, true));
  }
  if (remaining() <= 0) return stop(expired);
  notify({ label: "Verifying transaction" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(reject, Math.min(12_000, Math.max(0, remaining())));
    });
    const checks = await Promise.race([provider.evaluateTx(tx.tx), timeout]);
    if (!checks.length || checks.length !== tx.redeemers.length) return stop("Incomplete contract checks. Nothing was submitted.");
  } catch (error) {
    return stop(remaining() <= 0 ? expired : evaluationError(error, tx));
  } finally {
    clearTimeout(timer);
  }
  if (remaining() <= 0) return stop(expired);
  const hash = tx.txHash;
  const pending = { ...request, hash, until };
  persistPending(pending);
  notify({ label: "Submitting transaction", hash });
  try {
    await tx.submit({ signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    const message = submissionError(error);
    if (message) {
      persistPending(null);
      return stop(message);
    }
    const spent = codeOf(error) === "REJECTED" && /BadInputs|already spent/i.test(reason(error));
    const label = spent ? "Balances changed. Checking whether the transaction went through."
      : codeOf(error) === "REJECTED" ? "Submission rejected. Checking Cardano before you retry."
      : "Submission uncertain. Checking Cardano before you retry.";
    notify({ label, hash });
    return pending;
  }
  notify({ label: "Waiting for confirmation", hash });
  return pending;
}
