import { deserializeAddress, type UTxO } from "@meshsdk/core";
import { Agent } from "undici";

import { asBytes, asInt, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { hasAsset, lovelace } from "./ledger.js";
import { ADA, PRICE_SCALE, samplePoolReserves, type AssetId, type PoolSource } from "./pool.js";
import { DEFAULT_PARAMS } from "./settings.js";
import { publisherDnsLookup } from "./venue-fetch.js";

const KOIOS_URL = "https://api.koios.rest/api/v1/";
const QUOTE_WINDOW_MS = 15 * 60_000;
const MINUTE_MS = 60_000;
const MAX_POOL_STATES = 48;
const MAX_READ_MS = 20_000;
const MIN_RESERVE_CHANGES = 2;
const SUNDAE_POOL_NFT_PREFIX = "000de140";

export const NIGHT_ASSET = {
  policyId: "0691b2fecca1ac4f53cb6dfb00b7013e561d1f34403b957cbb5af1fa",
  tokenName: "4e49474854",
};
export const USDCX_ASSET = {
  policyId: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34",
  tokenName: "5553444378",
};

const minswap = {
  protocol: "minswap-v2",
  address: "addr1z84q0denmyep98ph3tmzwsmw0j7zau9ljmsqx6a4rvaau66j2c79gy9l76sdg0xwhd7r0c0kna0tycz4y5s6mlenh8pq777e2a",
  poolScriptHash: "ea07b733d932129c378af627436e7cbc2ef0bf96e0036bb51b3bde6b",
  authPolicy: "f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c",
  authName: "4d5350",
} as const;
type PoolLocator = { address: string; pair: string; maxAgeMs: number };
type MinswapPool = PoolLocator & PoolSource & { protocol: "minswap-v2"; lpName: string };
type SundaePool = PoolLocator & { protocol: "sundae-v3"; policyId: string; identifier: string; tokenName: string };
type PinnedPool = MinswapPool | SundaePool;
export const NIGHT_ADA_POOL = {
  ...minswap, base: NIGHT_ASSET, quote: ADA, pair: "NIGHT/ADA", maxAgeMs: 10 * MINUTE_MS,
  lpName: "e74c52975908a612d5ce68327040d449aae99f8b463bb6de046a1b23c5713169",
} satisfies MinswapPool;
const sundaeAdaUsdcxId = "bdf5e1ccc9aea3c8d587cc6b6fb74ea531538e96ab8cb7d56238698e";
export const SUNDAE_ADA_USDCX_POOL = {
  protocol: "sundae-v3", pair: "ADA/USDCx", maxAgeMs: 15 * MINUTE_MS,
  address: "addr1x8srqftqemf0mjlukfszd97ljuxdp44r372txfcr75wrz26rnxqnmtv3hdu2t6chcfhl2zzjh36a87nmd6dwsu3jenqsslnz7e",
  policyId: "e0302560ced2fdcbfcb2602697df970cd0d6a38f94b32703f51c312b",
  identifier: sundaeAdaUsdcxId,
  tokenName: SUNDAE_POOL_NFT_PREFIX + sundaeAdaUsdcxId,
} satisfies SundaePool;

type OutputRow = {
  address?: string;
  payment_addr?: { bech32: string };
  tx_hash: string;
  tx_index: number;
  is_spent?: boolean;
  block_time?: number;
  value: string;
  inline_datum?: { bytes: string };
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
};
type TransactionRow = {
  tx_hash: string;
  tx_timestamp: number;
  absolute_slot: number;
  tx_block_index: number;
  inputs: OutputRow[];
  outputs: OutputRow[];
};
type PoolReserves = ReturnType<typeof samplePoolReserves>;
type ReserveOutput = PoolReserves & { txHash: string; outputIndex: number };
export type PoolObservation = ReserveOutput & { observedAtMs: bigint };
export type PoolReading = {
  price: bigint;
  observedAtMs: bigint;
  windowStartMs: bigint;
  windowEndMs: bigint;
  observations: PoolObservation[];
};
type ReadOptions = { now?: () => number; fetch?: typeof fetch };
type FetchDispatcher = NonNullable<RequestInit["dispatcher"]>;

let dispatcher: Agent | undefined;

function queryKoios(request: typeof fetch, signal: AbortSignal) {
  const useDoh = process.env.DWELT_CHAIN_DOH === "1";
  if (useDoh) {
    dispatcher ??= new Agent({ connect: { lookup: publisherDnsLookup(), rejectUnauthorized: true } });
  }
  return async <Row>(path: string, body: unknown): Promise<Row[]> => {
    const result = await request(new URL(path, KOIOS_URL), {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      ...(useDoh ? { dispatcher: dispatcher as unknown as FetchDispatcher } : {}),
    });
    if (!result.ok) throw new Error(`Koios mainnet ${path.split("?")[0]} returned HTTP ${result.status}.`);
    const rows: unknown = await result.json();
    if (!Array.isArray(rows)) throw new Error("Koios mainnet did not return pool ledger data.");
    return rows as Row[];
  };
}

type PoolQuery = ReturnType<typeof queryKoios>;

function sundaeAssetMatches(datum: PlutusData | undefined, asset: AssetId): boolean {
  return datum?.list?.length === 2 && asBytes(datum.list[0]) === asset.policyId &&
    asBytes(datum.list[1]) === asset.tokenName;
}

function sampleSundaeReserves(utxo: UTxO, pool: SundaePool): PoolReserves {
  const { scriptHash } = deserializeAddress(utxo.output.address);
  const nft = pool.policyId + pool.tokenName;
  if (scriptHash !== pool.policyId || !hasAsset(utxo, nft) || !utxo.output.plutusData || utxo.output.amount.length !== 3) {
    throw new Error("This output does not hold the authenticated Sundae V3 pool.");
  }
  const [identifier, assets, circulatingLp, , , , , fees] = fieldsOf(decodeData(utxo.output.plutusData), 0, 8);
  if (asBytes(identifier) !== pool.identifier || assets?.list?.length !== 2 ||
      !sundaeAssetMatches(assets.list[0], ADA) || !sundaeAssetMatches(assets.list[1], USDCX_ASSET)) {
    throw new Error("The Sundae V3 pool's identity or assets differ from the pinned market.");
  }
  const protocolFees = asInt(fees);
  const baseReserve = lovelace(utxo) - protocolFees;
  const quoteUnit = USDCX_ASSET.policyId + USDCX_ASSET.tokenName;
  const quoteReserve = BigInt(utxo.output.amount.find(asset => asset.unit === quoteUnit)?.quantity ?? "0");
  if (asInt(circulatingLp) <= 0n || protocolFees < 0n || baseReserve <= 0n || quoteReserve <= 0n) {
    throw new Error("The Sundae V3 pool's reserves are empty or underfunded.");
  }
  const price = quoteReserve * PRICE_SCALE / baseReserve;
  if (price <= 0n) throw new Error("The Sundae V3 pool price rounds to zero.");
  return { price, baseReserve, quoteReserve };
}

function reservesAt(row: OutputRow, pool: PinnedPool): ReserveOutput | undefined {
  const address = row.address ?? row.payment_addr?.bech32;
  if (!address || (pool.protocol === "minswap-v2" && address !== pool.address) || !row.inline_datum?.bytes ||
      !/^[0-9a-f]{64}$/.test(row.tx_hash) || !Number.isSafeInteger(row.tx_index) || row.tx_index < 0 ||
      !Array.isArray(row.asset_list)) return;
  const utxo: UTxO = {
    input: { txHash: row.tx_hash, outputIndex: row.tx_index },
    output: {
      address, plutusData: row.inline_datum.bytes,
      amount: [
        { unit: "lovelace", quantity: row.value },
        ...row.asset_list.map(asset => ({ unit: asset.policy_id + asset.asset_name, quantity: asset.quantity })),
      ],
    },
  };
  try {
    const reserves = pool.protocol === "minswap-v2" ? samplePoolReserves(utxo, pool) : sampleSundaeReserves(utxo, pool);
    return { ...utxo.input, ...reserves };
  } catch {
    return undefined;
  }
}

function sameReserves(a: PoolReserves, b: PoolReserves): boolean {
  return a.baseReserve === b.baseReserve && a.quoteReserve === b.quoteReserve;
}

async function currentPool(pool: PinnedPool, query: PoolQuery): Promise<PoolObservation> {
  const addressFilter = pool.protocol === "minswap-v2" ? `&address=eq.${pool.address}` : "";
  const path = `asset_utxos?is_spent=eq.false${addressFilter}`;
  const asset = pool.protocol === "minswap-v2"
    ? [pool.authPolicy, pool.lpName]
    : [pool.policyId, pool.tokenName];
  const rows = await query<OutputRow>(path, {
    _asset_list: [asset], _extended: true,
  });
  const matching = rows.flatMap(row => {
    const { block_time: time } = row;
    if (row.is_spent !== false || time === undefined || !Number.isSafeInteger(time) || time <= 0) return [];
    const reserves = reservesAt(row, pool);
    return reserves ? [{ ...reserves, observedAtMs: BigInt(time) * 1_000n }] : [];
  });
  if (matching.length !== 1) throw new Error(`Expected exactly one authenticated unspent ${pool.pair} pool output.`);
  return matching[0];
}

async function poolTransaction(ref: ReserveOutput, pool: PinnedPool, query: PoolQuery) {
  const rows = await query<TransactionRow>("tx_info?select=tx_hash,tx_timestamp,absolute_slot,tx_block_index,inputs,outputs", {
    _tx_hashes: [ref.txHash], _inputs: true, _assets: true, _scripts: true, _bytecode: true,
  });
  const [tx] = rows;
  if (rows.length !== 1 || tx.tx_hash !== ref.txHash || !Number.isSafeInteger(tx.tx_timestamp) || tx.tx_timestamp <= 0 ||
      !Number.isSafeInteger(tx.absolute_slot) || tx.absolute_slot < 0 ||
      !Number.isSafeInteger(tx.tx_block_index) || tx.tx_block_index < 0 ||
      !Array.isArray(tx.outputs) || !Array.isArray(tx.inputs)) {
    throw new Error(`Cannot authenticate ${pool.pair} pool transaction ${ref.txHash}.`);
  }
  const matches = tx.outputs.filter(row => row.tx_hash === ref.txHash && row.tx_index === ref.outputIndex);
  const output = matches.length === 1 ? reservesAt(matches[0], pool) : undefined;
  if (!output || !sameReserves(ref, output)) throw new Error(`The confirmed ${pool.pair} pool output and indexed reserves disagree.`);
  return tx;
}

async function readPool(pool: PinnedPool, { now = Date.now, fetch: request = fetch }: ReadOptions = {}): Promise<PoolReading> {
  const query = queryKoios(request, AbortSignal.timeout(MAX_READ_MS));
  const latest = await currentPool(pool, query);
  function requireCurrent(time: bigint) {
    const age = BigInt(now()) - time;
    if (age < 0n || age >= BigInt(pool.maxAgeMs)) throw new Error(`The latest ${pool.pair} reserve change is outside its freshness limit.`);
  }
  requireCurrent(latest.observedAtMs);
  let newest = latest;
  let transaction = await poolTransaction(latest, pool, query);
  if (BigInt(transaction.tx_timestamp) * 1_000n !== latest.observedAtMs) {
    throw new Error(`The indexed ${pool.pair} pool output and its transaction timestamps disagree.`);
  }

  const history = [latest];
  let windowEndMs: bigint | undefined;
  let windowStartMs: bigint | undefined;
  for (let step = 0; step < MAX_POOL_STATES - 1; step++) {
    const matches = transaction.inputs.flatMap(row => {
      const predecessor = reservesAt(row, pool);
      return predecessor ? [predecessor] : [];
    });
    if (matches.length !== 1) throw new Error(`The ${pool.pair} pool does not have a unique authenticated predecessor.`);
    const [input] = matches;
    const previous = await poolTransaction(input, pool, query);
    const older = { ...input, observedAtMs: BigInt(previous.tx_timestamp) * 1_000n };
    if (older.observedAtMs > newest.observedAtMs ||
        previous.absolute_slot > transaction.absolute_slot ||
        (previous.absolute_slot === transaction.absolute_slot && previous.tx_block_index >= transaction.tx_block_index)) {
      throw new Error(`The ${pool.pair} pool predecessor is out of ledger order.`);
    }
    if (windowEndMs === undefined && !sameReserves(older, newest)) {
      windowEndMs = newest.observedAtMs;
      requireCurrent(windowEndMs);
      windowStartMs = windowEndMs - BigInt(QUOTE_WINDOW_MS);
    }
    history.push(older);
    if (windowStartMs !== undefined && older.observedAtMs <= windowStartMs) break;
    newest = older;
    transaction = previous;
  }
  if (windowEndMs === undefined || windowStartMs === undefined || history[history.length - 1].observedAtMs > windowStartMs) {
    throw new Error(`The ${pool.pair} pool lacks a complete authenticated 15-minute history.`);
  }

  const observations = history.reverse();
  if (observations.some(observation => observation.quoteReserve < BigInt(DEFAULT_PARAMS.minDepth))) {
    throw new Error(`The ${pool.pair} pool fell below its minimum quote reserve.`);
  }
  const changes = observations.filter((observation, index) => index === 0 || !sameReserves(observations[index - 1], observation));
  const changeTimes = new Set<bigint>();
  let cumulative = 0n;
  for (const [index, observation] of changes.entries()) {
    const next = changes[index + 1];
    if (!next) break;
    const elapsed = next.observedAtMs - observation.observedAtMs;
    if (elapsed > BigInt(QUOTE_WINDOW_MS)) throw new Error(`The ${pool.pair} pool history contains a gap longer than its price window.`);
    const start = observation.observedAtMs > windowStartMs ? observation.observedAtMs : windowStartMs;
    cumulative += observation.price * (next.observedAtMs - start);
    if (next.observedAtMs > windowStartMs) changeTimes.add(next.observedAtMs);
  }
  if (changeTimes.size < MIN_RESERVE_CHANGES) {
    throw new Error(`The ${pool.pair} pool has too few reserve changes for a time-weighted price.`);
  }
  requireCurrent(windowEndMs);
  return {
    price: cumulative / BigInt(QUOTE_WINDOW_MS), observedAtMs: windowEndMs,
    windowStartMs, windowEndMs, observations,
  };
}

export const readNightAdaPool = (options?: ReadOptions) => readPool(NIGHT_ADA_POOL, options);
export const readSundaeAdaUsdcxPool = (options?: ReadOptions) => readPool(SUNDAE_ADA_USDCX_POOL, options);
