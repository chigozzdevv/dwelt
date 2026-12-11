import type { UTxO } from "@meshsdk/core";
import { outRef } from "./ledger.js";
import { ADA, samplePoolReserves, type PoolSource } from "./pool.js";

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

export async function koios<T>(path: string, body?: unknown, network = "preprod"): Promise<T[]> {
  const host = network === "mainnet" ? "api.koios.rest" : "preprod.koios.rest";
  const response = await fetch(`https://${host}/api/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(network === "mainnet" ? 8_000 : 20_000),
  });
  if (!response.ok) throw new Error(`Koios ${path.split("?")[0]} returned HTTP ${response.status}.`);
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error("Koios returned an unexpected response.");
  return rows;
}

export async function readOutput(policy: string, token: string, address: string, network?: "mainnet" | "preprod") {
  const rows = await koios<OutputRow>(`asset_utxos?is_spent=eq.false&address=eq.${address}`, {
    _asset_list: [[policy, token]], _extended: true,
  }, network);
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

const mainnetPoolAddress = "addr1z84q0denmyep98ph3tmzwsmw0j7zau9ljmsqx6a4rvaau66j2c79gy9l76sdg0xwhd7r0c0kna0tycz4y5s6mlenh8pq777e2a";
const mainnetPool = {
  poolScriptHash: "ea07b733d932129c378af627436e7cbc2ef0bf96e0036bb51b3bde6b",
  authPolicy: "f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c",
  authName: "4d5350",
  lpName: "4c414a51eac26e5f913a91265c2882e013e1d74dab9a5fe2f875f7df7c9bb4c1",
  base: ADA,
  quote: { policyId: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34", tokenName: "5553444378" },
} satisfies PoolSource;

export async function readMainnetPoolComparison() {
  const { utxo, confirmedAt } = await readOutput(mainnetPool.authPolicy, mainnetPool.lpName, mainnetPoolAddress, "mainnet");
  const sample = samplePoolReserves(utxo, mainnetPool);
  return { pair: "ADA/USDCx", venue: "Minswap V2", network: "mainnet",
    output: outRef(utxo), confirmedAt, spot: sample.price.toString() };
}
