import type { UTxO } from "@meshsdk/core";
import { asInt, decodeData, fieldsOf } from "./data.js";
import { hasAsset, outRef } from "./ledger.js";
import { ADA, poolSample, type PoolSource } from "./pool.js";

const poolAddress = "addr_test1zrtt4xm4p84vse3g3l6swtf2rqs943t0w39ustwdszxt3l5rajt8r8wqtygrfduwgukk73m5gcnplmztc5tl5ngy0upqhns793";
const pool = {
  poolScriptHash: "d6ba9b7509eac866288ff5072d2a18205ac56f744bc82dcd808cb8fe",
  authPolicy: "d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b",
  authName: "4d5350",
  lpName: "9e31ea789e7067d3ea0b557c6b088a896d21e4d88054d7c191d8cd06a8ea8398",
  base: ADA,
  quote: { policyId: "11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214", tokenName: "0014df10745553444d" },
} satisfies PoolSource;

const charli3 = {
  address: "addr_test1wzn5ee2qaqvly3hx7e0nk3vhm240n5muq3plhjcnvx9ppjgf62u6a",
  policy: "1116903479e7320b8e4592207aaebf627898267fcd80e2d9646cbf07",
  token: "4f7261636c6546656564",
};

interface OutputRow {
  address: string;
  tx_hash: string;
  tx_index: number;
  value: string;
  is_spent: boolean;
  block_time: number;
  inline_datum: { bytes: string } | null;
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
}

async function koios<T>(path: string, body?: unknown): Promise<T[]> {
  const response = await fetch(`https://preprod.koios.rest/api/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Koios ${path.split("?")[0]} returned HTTP ${response.status}.`);
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error("Koios returned an unexpected response.");
  return rows;
}

async function readOutput(policy: string, token: string, address: string) {
  const rows = await koios<OutputRow>(`asset_utxos?is_spent=eq.false&address=eq.${address}`, {
    _asset_list: [[policy, token]], _extended: true,
  });
  if (rows.length !== 1) throw new Error(`Expected one matching output at ${address}, found ${rows.length}.`);
  const [row] = rows;
  if (row.is_spent !== false || row.address !== address || !row.inline_datum?.bytes ||
      !/^[0-9a-f]{64}$/.test(row.tx_hash) || !Number.isSafeInteger(row.tx_index) || row.tx_index < 0 ||
      !Number.isSafeInteger(row.block_time) || row.block_time <= 0) {
    throw new Error("Expected an unspent source with an inline datum at the pinned address.");
  }
  const utxo: UTxO = {
    input: { txHash: row.tx_hash, outputIndex: row.tx_index },
    output: {
      address, plutusData: row.inline_datum.bytes,
      amount: [{ unit: "lovelace", quantity: row.value }, ...row.asset_list.map((a) => ({
        unit: a.policy_id + a.asset_name, quantity: a.quantity,
      }))],
    },
  };
  return { utxo, datum: row.inline_datum.bytes, confirmedAt: new Date(row.block_time * 1000).toISOString() };
}

function decimal(value: bigint, places: number) {
  const digits = value.toString().padStart(places + 1, "0");
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

export function readCharli3Quote(datum: string, checkedAt: number) {
  const [inner] = fieldsOf(decodeData(datum), 0, 1);
  const [values] = fieldsOf(inner, 2, 1);
  const entries = new Map(values.map?.map(({ k, v }) => [asInt(k), asInt(v)]));
  if (entries.size !== 3 || values.map?.length !== 3) throw new Error("Unexpected Charli3 feed fields.");
  const price = entries.get(0n);
  const start = entries.get(1n);
  const end = entries.get(2n);
  if (price === undefined || price <= 0n || start === undefined || start < 0n || end === undefined || end <= start) {
    throw new Error("Invalid Charli3 price or validity interval.");
  }
  const timestamp = BigInt(checkedAt);
  const status = timestamp < start ? "future" : timestamp >= end ? "expired" : "within-validity";
  return { lastPublishedUsdPerAda: decimal(price, 6), status,
    publishedAt: new Date(Number(start)).toISOString(), expiresAt: new Date(Number(end)).toISOString() };
}

async function inspectPool() {
  const { utxo, confirmedAt } = await readOutput(pool.authPolicy, pool.lpName, poolAddress);
  const sample = poolSample(utxo, pool);
  return {
    pair: "tADA/tUSDM", tUsdmPerTestAda: decimal(sample.price, 12),
    poolOutput: outRef(utxo), poolOutputConfirmedAt: confirmedAt,
  };
}

async function inspectCharli3(checkedAt: number) {
  const { utxo, datum } = await readOutput(charli3.policy, charli3.token, charli3.address);
  if (!hasAsset(utxo, charli3.policy + charli3.token)) throw new Error("Missing Charli3 feed NFT.");
  return { pair: "ADA/USD", ...readCharli3Quote(datum, checkedAt), feedOutput: outRef(utxo) };
}

function result<T>(check: PromiseSettledResult<T>) {
  if (check.status === "fulfilled") return check.value;
  return { error: check.reason instanceof Error ? check.reason.message : String(check.reason) };
}

export async function inspectPreprod() {
  const checkedAt = Date.now();
  const [minswap, usd, tip] = await Promise.allSettled([
    inspectPool(), inspectCharli3(checkedAt), koios<{ block_time: number }>("tip").then(([block]) => {
      if (!block || !Number.isSafeInteger(block.block_time) || block.block_time <= 0) throw new Error("Invalid Preprod tip.");
      return new Date(block.block_time * 1000).toISOString();
    }),
  ]);
  return {
    network: "preprod", checkedAt: new Date(checkedAt).toISOString(), indexerTipAt: result(tip),
    minswap: result(minswap), charli3: result(usd),
    lookupsComplete: [minswap, usd, tip].every((check) => check.status === "fulfilled"),
  };
}
