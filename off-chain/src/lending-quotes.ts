import type { LendingLoan, LendingPool } from "./lending.js";
import { PRICE_SCALE } from "./price-scale.js";

const BPS = 10_000n;

export const LENDING_RISK = Object.freeze({
  maxLtvBps: 6_000,
  liquidationLtvBps: 7_500,
  liquidationBonusBps: 500,
  originationFeeBps: 50,
  poolBuffer: 3_000_000n,
  receiptRent: 2_000_000n,
  loanRent: 2_000_000n,
});

export function quoteSupply(pool: Pick<LendingPool, "cash" | "debt" | "shares">, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const assets = pool.cash + pool.debt;
  if (pool.shares === 0n && assets === 0n) return amount;
  return assets > 0n ? amount * pool.shares / assets : 0n;
}

export function quoteWithdrawal(pool: Pick<LendingPool, "cash" | "debt" | "shares">, shares: bigint): bigint {
  return pool.shares > 0n && shares > 0n ? shares * (pool.cash + pool.debt) / pool.shares : 0n;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export function quoteBorrow(debt: bigint): { fee: bigint; received: bigint } {
  const fee = debt > 0n ? ceilDiv(debt * BigInt(LENDING_RISK.originationFeeBps), BPS) : 0n;
  return { fee, received: debt - fee };
}

export function collateralValue(collateral: bigint, price: bigint): bigint {
  return collateral * price / PRICE_SCALE;
}

export function maximumDebt(collateral: bigint, price: bigint): bigint {
  return collateral * price * BigInt(LENDING_RISK.maxLtvBps) / (PRICE_SCALE * BPS);
}

export function quoteLiquidation(loan: Pick<LendingLoan, "collateral" | "debt">, price: bigint) {
  const { collateral, debt } = loan;
  const eligible = price > 0n && debt > 0n && collateral > 0n &&
    debt * PRICE_SCALE * BPS >= collateral * price * BigInt(LENDING_RISK.liquidationLtvBps);
  const gross = debt * (BPS + BigInt(LENDING_RISK.liquidationBonusBps)) * PRICE_SCALE;
  const unit = price * BPS;
  const target = eligible ? ceilDiv(gross, unit) : 0n;
  const seized = target < collateral ? target : collateral;
  const recovery = !eligible ? 0n : target <= collateral ? debt
    : collateral * unit / ((BPS + BigInt(LENDING_RISK.liquidationBonusBps)) * PRICE_SCALE);
  return { eligible, recovery, writeOff: eligible ? debt - recovery : 0n, seized, returned: collateral - seized };
}
