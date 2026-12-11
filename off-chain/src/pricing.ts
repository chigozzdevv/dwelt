import { type UTxO } from "@meshsdk/core";

import { type FixtureFx, type FxOracle, type FxReading, type FxStatus, fxReportStatus } from "./fx.js";
import { outRef } from "./ledger.js";
import { type Position } from "./market.js";

export type UsdRisk = {
  maxLeverage: number;
  maintenanceBps: number;
  outageMs: number;
};

export type UsdConfig = UsdRisk & {
  fx: FxOracle;
  stableSymbol?: string;
  fixtureFx?: FixtureFx;
};

export function validateUsdRisk(usd: UsdRisk, maxAgeMs: number) {
  if (!usd || ![usd.maxLeverage, usd.maintenanceBps, usd.outageMs].every((v) => Number.isSafeInteger(v) && v > 0) ||
    usd.maintenanceBps > 10_000 || usd.outageMs <= maxAgeMs) {
    throw new Error("Invalid USD market leverage, maintenance, or outage delay.");
  }
}

export type UsdReading = {
  status: FxStatus;
  confirmed: bigint | null;
  twap: bigint | null;
  spot: bigint | null;
  stableUsdMicros: bigint | null;
  observedAtMs: bigint | null;
  expiresAtMs: bigint | null;
  outRef: string | null;
};

export const USD_MICROS = 1_000_000n;
const BPS = 10_000n;

type RiskPosition = Pick<Position, "side" | "entryPrice" | "size" | "margin">;

function inBpsRange(bps: number): boolean {
  return Number.isSafeInteger(bps) && bps >= 0 && bps <= Number(BPS);
}

export function costToMove(depth: bigint, moveBps: number): bigint {
  if (depth < 0n || !inBpsRange(moveBps)) throw new RangeError("Cost needs nonnegative depth and a move from 0 to 10,000 basis points.");
  const move = BigInt(moveBps);
  return depth * move * move * (BPS - move) / (4n * BPS ** 3n);
}

export function anchorOk(reported: bigint, reading: { twap: bigint }, maxDeviationBps: number): boolean {
  if (reported <= 0n || reading.twap <= 0n || !inBpsRange(maxDeviationBps)) return false;
  const deviation = reported >= reading.twap ? reported - reading.twap : reading.twap - reported;
  return deviation * BPS <= reading.twap * BigInt(maxDeviationBps);
}

export function stablePriceToUsd(stablePrice: bigint, stableUsdMicros: bigint): bigint {
  return stablePrice * stableUsdMicros / USD_MICROS;
}

export function readUsdPrice(
  fx: FxReading | undefined, maxAgeMs: number, asOfMs: bigint,
  price: bigint, twap: bigint | null, spot: bigint | null,
): UsdReading {
  const report = fx?.report;
  const status = report ? fxReportStatus(report, maxAgeMs, asOfMs) : "missing";
  const convert = (value: bigint | null) => {
    if (!report || status !== "live" || value === null) return null;
    const converted = stablePriceToUsd(value, report.stableUsdMicros);
    return converted > 0n ? converted : null;
  };
  return {
    status, confirmed: convert(price), twap: convert(twap), spot: convert(spot),
    stableUsdMicros: report?.stableUsdMicros ?? null, observedAtMs: report?.observedAtMs ?? null,
    expiresAtMs: report?.expiresAtMs ?? null, outRef: fx ? outRef(fx.utxo) : null,
  };
}

export function usdPnlNumerator(position: Pick<Position, "side" | "size" | "entryPrice">, exitPrice: bigint): bigint {
  const move = position.side === "long" ? exitPrice - position.entryPrice : position.entryPrice - exitPrice;
  return position.size * move;
}

export function isLiquidatable(position: RiskPosition & Pick<Position, "reserve">, exitPrice: bigint, maintenanceBps: number): boolean {
  if (exitPrice <= 0n) return false;
  const posted = position.margin * exitPrice;
  const reserve = position.reserve * exitPrice;
  const pnl = usdPnlNumerator(position, exitPrice);
  const boundedPnl = pnl < -posted ? -posted : pnl > reserve ? reserve : pnl;
  return (posted + boundedPnl) * BPS <= position.size * BigInt(maintenanceBps) * exitPrice;
}

export function liquidationPrice(position: RiskPosition, maintenanceBps: number): bigint | null {
  const { side, entryPrice, size, margin } = position;
  if (entryPrice <= 0n || size <= 0n || margin <= 0n ||
    !Number.isSafeInteger(maintenanceBps) || maintenanceBps <= 0 || maintenanceBps > Number(BPS)) return null;
  const maintenance = size * BigInt(maintenanceBps);
  if (margin * BPS <= maintenance) return null;
  const numerator = size * entryPrice * BPS;
  if (side === "long") {
    const cutoff = numerator / ((margin + size) * BPS - maintenance);
    return cutoff > 0n ? cutoff : null;
  }
  const divisor = (size - margin) * BPS + maintenance;
  return divisor > 0n ? (numerator + divisor - 1n) / divisor : null;
}

export type MarketPricing = { utxo: UTxO; fxUtxo?: UTxO; price: bigint };
