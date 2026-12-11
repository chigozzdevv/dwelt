import { type UTxO } from "@meshsdk/core";

import { type FixtureFx, type FxOracle, type FxReading, type FxStatus, fxReportStatus } from "./fx.js";
import { outRef } from "./ledger.js";

export type UsdConfig = {
  fx: FxOracle;
  stableSymbol?: string;
  fixtureFx?: FixtureFx;
};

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

export type MarketPricing = { utxo: UTxO; fxUtxo?: UTxO; price: bigint };
