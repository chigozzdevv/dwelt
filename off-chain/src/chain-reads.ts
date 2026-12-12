import type { UTxO } from "@meshsdk/core";
import { Agent } from "undici";
import { publisherDnsLookup } from "./venue-fetch.js";

let dispatcher: Agent | undefined;
let retryDirectAt = 0;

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

type ReadOptions = { request?: typeof fetch; signal?: AbortSignal; timeoutMs?: number };

export async function koios<T>(path: string, body?: unknown, network = "preprod", options: ReadOptions = {}): Promise<T[]> {
  const host = network === "mainnet" ? "api.koios.rest" : "preprod.koios.rest";
  const timeout = AbortSignal.timeout(options.timeoutMs ?? (network === "mainnet" ? 12_000 : 20_000));
  const url = new URL(`https://${host}/api/v1/${path}`);
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json", accept: "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  };
  const request = options.request ?? fetch;
  const get = (doh: boolean) => {
    if (!doh) return request(url, init);
    dispatcher ??= new Agent({ connect: { lookup: publisherDnsLookup(), rejectUnauthorized: true } });
    return request(url, { ...init, dispatcher } as unknown as RequestInit);
  };
  const automatic = network === "mainnet" && !options.request && !process.env.DWELT_CHAIN_DOH;
  const useDoh = process.env.DWELT_CHAIN_DOH === "1" || (automatic && Date.now() < retryDirectAt);
  const response = await get(useDoh).catch(async (error: unknown) => {
    const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
    if (!automatic || init.signal?.aborted ||
        !["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")) throw error;
    const result = await get(!useDoh);
    if (result.ok) retryDirectAt = useDoh ? 0 : Date.now() + 60_000;
    return result;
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
