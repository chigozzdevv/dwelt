import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { TxBuilder, type BuiltTx } from "@meshsdk/core";

import type { MarketInput } from "./ledger.js";
import { trackAdaPublication, watchAdaPublication } from "./node.js";

const defaultPath = "ada-pending.json";
export type DeliveryReference = { txHash: string; outputIndex: number; observedAtMs: string };

export async function restoreAdaDelivery(input: MarketInput, policyId: string, file = defaultPath) {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const record = JSON.parse(contents) as {
    policyId: string; transaction: ReturnType<BuiltTx["toJSON"]>; reference?: DeliveryReference;
  };
  if (record.policyId !== policyId) throw new Error("The pending ADA/USD publication belongs to a different feed.");
  const built = await new TxBuilder(input).restore(record.transaction);
  if (!built.signedTx) throw new Error("The pending ADA/USD publication is missing its signature.");
  return { txHash: built.txHash, check: watchAdaPublication(built), reference: record.reference };
}

export async function recordAdaDelivery(built: BuiltTx, policyId: string, file = defaultPath, reference?: DeliveryReference) {
  const check = await trackAdaPublication(built, () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ policyId, transaction: built.toJSON(), reference }), { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  });
  return { txHash: built.txHash, check, reference };
}

export function clearAdaDelivery(file = defaultPath) {
  rmSync(file, { force: true });
}
