import type { BuiltTx } from "@meshsdk/core";
import { afterEach, expect, it, vi } from "vitest";
import { restorePending } from "./lending-market";
import { sendLendingTx, type Notice } from "./lending-tx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(price = true) {
  const entries = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => entries.get(key),
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  const ref = { txHash: "b".repeat(64), outputIndex: 0 };
  const evaluateTx = vi.fn(async (_tx: string) => [{ tag: "SPEND" as const, index: 0, budget: { mem: 1, steps: 1 } }]);
  const sign = vi.fn(async () => {});
  const submit = vi.fn(async () => {});
  const validity = { until: Date.now() + 80_000 };
  const tx = { txHash: "a".repeat(64), validity, tx: "unsigned", redeemers: [{}], referenceInputs: price ? [ref] : [], sign, submit };
  const build = vi.fn(async () => tx as unknown as BuiltTx);
  const notify = vi.fn<(notice: Notice) => void>();
  const request = { network: "preprod", poolUnit: "c".repeat(64), pair: "tusdm-ada", done: "Loan opened" } as const;
  const run = () => sendLendingTx({ evaluateTx }, build, request, notify);
  return { run, tx, sign, submit, build, notify, evaluateTx, ref };
}

it.each([
  [{ code: "SIGN_DECLINED" }, "Signing cancelled"],
  [{ code: "SIGNER_FAILED", cause: { code: 1, info: "private extension detail" } }, "Signing failed"],
  [{ code: "SIGNER_FAILED", details: { walletCode: -4 } }, "Wallet account changed"],
  [{ code: "MISSING_SIGNATURES" }, "Missing wallet signature"],
  [new Error("private extension detail"), "Signing failed"],
] as const)("stops before submission on a wallet error (%s)", async (failure, expected) => {
  const { run, sign, submit, notify, evaluateTx } = setup();
  sign.mockRejectedValue(failure);
  await expect(run()).resolves.toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(evaluateTx).not.toHaveBeenCalled();
  expect(restorePending()).toBeNull();
  expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining(expected), error: true });
  expect(JSON.stringify(notify.mock.calls)).not.toContain("private extension detail");
});

it("keeps raw build errors out of the UI", async () => {
  const { run, build, sign, notify } = setup();
  build.mockRejectedValue(new Error("raw provider response"));
  await expect(run()).resolves.toBeNull();
  expect(sign).not.toHaveBeenCalled();
  expect(JSON.stringify(notify.mock.calls)).not.toContain("raw provider response");
});

it("checks expiry before opening a wallet, after signing and after verifying inputs", async () => {
  vi.useFakeTimers();
  for (const phase of ["build", "sign", "check"]) {
    const { run, tx, sign, submit, evaluateTx, notify } = setup();
    const expire = () => { vi.setSystemTime(tx.validity.until + 1); };
    if (phase === "build") expire();
    if (phase === "sign") sign.mockImplementation(async () => expire());
    if (phase === "check") evaluateTx.mockImplementation(async () => { expire(); return [{ tag: "SPEND", index: 0, budget: { mem: 1, steps: 1 } }]; });
    await expect(run()).resolves.toBeNull();
    expect(sign).toHaveBeenCalledTimes(phase === "build" ? 0 : 1);
    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining("expired"), error: true });
  }
});

it("stops if the pool or the oracle changed during approval", async () => {
  for (const price of [true, false]) {
    const { run, evaluateTx, ref, submit, notify } = setup(price);
    evaluateTx.mockRejectedValue(JSON.stringify({ reason: "Unknown transaction input (missing from UTxO set): " + ref.txHash + "#0" }));
    await expect(run()).resolves.toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining(price ? "oracle" : "pool"), error: true });
  }
});

it("stops on a stalled preflight without dispatching a late transaction", async () => {
  vi.useFakeTimers();
  const { run, evaluateTx, submit } = setup();
  evaluateTx.mockImplementation(() => new Promise(() => {}));
  const sent = run();
  await vi.advanceTimersByTimeAsync(12_001);
  await expect(sent).resolves.toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("refuses to submit when the evaluator returns incomplete checks", async () => {
  const { run, evaluateTx, submit } = setup();
  evaluateTx.mockResolvedValue([]);
  await expect(run()).resolves.toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(restorePending()).toBeNull();
});

it("allows repayment without an oracle read and persists the hash before delivery", async () => {
  const { run, evaluateTx, submit, tx, sign } = setup(false);
  let stored: string | undefined;
  submit.mockImplementation(async () => { stored = restorePending()?.hash; });
  await expect(run()).resolves.toMatchObject({ hash: tx.txHash, pair: "tusdm-ada" });
  expect(stored).toBe(tx.txHash);
  expect(evaluateTx).toHaveBeenCalledWith("unsigned");
  expect(sign).toHaveBeenCalledWith(expect.objectContaining({ partial: false }));
  expect(submit).toHaveBeenCalledOnce();
});

it.each(["REJECTED", "SUBMIT_FAILED", "ABORTED"])("tracks %s without exposing internals or submitting twice", async code => {
  const { run, submit, build, notify, tx } = setup();
  submit.mockRejectedValue(Object.assign(new Error("the ledger refused the transaction, internal detail"), { code }));
  const pending = await run();
  expect(pending?.hash).toBe(tx.txHash);
  expect(restorePending()).toEqual(pending);
  expect(build).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining("Checking Cardano"), hash: tx.txHash });
  expect(JSON.stringify(notify.mock.calls)).not.toContain("internal detail");
});

it("clears the pending hash for a definite rejection and tells the borrower why", async () => {
  const { run, submit, notify } = setup();
  submit.mockRejectedValue({ code: "REJECTED", cause: JSON.stringify({ data: { message: "OutsideValidityIntervalUTxO" } }) });
  await expect(run()).resolves.toBeNull();
  expect(restorePending()).toBeNull();
  expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining("signing window"), error: true });
});

it("keeps checking a spent input response because the original transaction might have landed", async () => {
  const { run, submit, tx, notify } = setup();
  submit.mockRejectedValue({ code: "REJECTED", cause: { data: { message: "BadInputsUTxO" } } });
  await expect(run()).resolves.toMatchObject({ hash: tx.txHash });
  expect(restorePending()?.hash).toBe(tx.txHash);
  expect(notify).toHaveBeenLastCalledWith({ label: expect.stringContaining("Checking whether"), hash: tx.txHash });
});
