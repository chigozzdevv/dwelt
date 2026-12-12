import { koios } from "./chain-reads.js";
import { POOL_WINDOW_MS, type MainnetFeed } from "./feed-catalog.js";
import type { PoolSample } from "./mainnet-pools.js";
import { reservesAt, type TransactionRow } from "./pool-source.js";
import { DEFAULT_PARAMS } from "./settings.js";

const LIMIT = 64;
type State = { timeMs: number; spot: bigint; depth: bigint; output: string };
export type PoolPoint = State & { twap: bigint | null };

export function poolAverages(states: readonly State[]): PoolPoint[] {
  return states.map((state, index) => {
    const start = state.timeMs - POOL_WINDOW_MS;
    let end = state.timeMs;
    let changes = 0;
    let total = 0n;
    for (let i = index - 1; i >= 0; i--) {
      const current = states[i];
      if (end <= current.timeMs || end - current.timeMs > POOL_WINDOW_MS) break;
      if (current.spot !== states[i + 1].spot || current.depth !== states[i + 1].depth) changes++;
      const from = Math.max(start, current.timeMs);
      total += current.spot * BigInt(end - from);
      end = from;
      if (end === start) break;
    }
    return { ...state, twap: end === start && changes >= 2 ? total / BigInt(POOL_WINDOW_MS) : null };
  });
}

export function poolHistory(feed: MainnetFeed, latest: PoolSample, rows: TransactionRow[]): PoolPoint[] {
  const pool = { ...feed.source, address: feed.poolAddress, protocol: "minswap-v2" as const };
  const lookup = new Map(rows.map(row => [row.tx_hash, row]));
  if (lookup.size !== rows.length) throw new Error("Duplicate pool transaction.");
  const states: State[] = [];
  let expected = latest.poolOutRef;
  let next: TransactionRow | undefined;
  let expectedPrice = latest.spot;
  let expectedDepth = latest.depth;
  while (lookup.size) {
    const hash = expected.split("#")[0];
    const tx = lookup.get(hash);
    if (!tx) break;
    lookup.delete(hash);
    const timeMs = tx.tx_timestamp * 1000;
    if (!Number.isSafeInteger(tx.tx_timestamp) || !Number.isSafeInteger(timeMs) || timeMs <= 0 ||
        !Number.isSafeInteger(tx.tx_block_index) || tx.tx_block_index < 0 ||
        !Number.isSafeInteger(tx.absolute_slot) || tx.absolute_slot < 0 || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs) ||
        (next ? timeMs > next.tx_timestamp * 1000 || tx.absolute_slot > next.absolute_slot ||
          (tx.absolute_slot === next.absolute_slot && tx.tx_block_index >= next.tx_block_index)
          : timeMs !== latest.poolTimeMs)) throw new Error("Invalid pool transaction order.");
    const outputs = tx.outputs.filter(o => o.tx_hash + "#" + o.tx_index === expected);
    const reserves = outputs.length === 1 && reservesAt(outputs[0], pool);
    if (!reserves || reserves.price !== expectedPrice || reserves.quoteReserve !== expectedDepth) {
      throw new Error("Pool reserves disagree with their successor.");
    }
    if (reserves.quoteReserve < BigInt(DEFAULT_PARAMS.minDepth)) break;
    if (states.at(-1)?.timeMs !== timeMs) states.push({ output: expected, timeMs, spot: reserves.price, depth: reserves.quoteReserve });
    const inputs = tx.inputs.map(input => reservesAt(input, pool)).filter(input => input != null);
    if (inputs.length !== 1) break;
    const input = inputs[0];
    expected = input.txHash + "#" + input.outputIndex;
    expectedPrice = input.price;
    expectedDepth = input.quoteReserve;
    next = tx;
  }
  if (!states.length) throw new Error("Missing current pool transaction.");
  return poolAverages(states.reverse());
}

export async function readPoolHistory(feed: MainnetFeed, latest: PoolSample, previous: readonly PoolPoint[] = []) {
  const { authPolicy, lpName } = feed.source;
  const path = `asset_txs?_asset_policy=${authPolicy}&_asset_name=${lpName}&_history=true&order=block_time.desc&limit=${LIMIT}`;
  const options = { signal: AbortSignal.timeout(28_000), timeoutMs: 12_000, retry: true };
  const ids = await koios<{ tx_hash: string; block_time: number }>(path, undefined, "mainnet", options);
  if (!ids.length || ids.some(row => !/^[a-f0-9]{64}$/.test(row?.tx_hash) ||
      !Number.isSafeInteger(row.block_time) || row.block_time <= 0)) {
    throw new Error("Missing or malformed pool transaction list.");
  }
  const anchor = previous.at(-1);
  const linked = anchor && anchor.timeMs < latest.poolTimeMs &&
    ids.some(row => row.tx_hash === anchor.output.split("#")[0] && row.block_time * 1_000 === anchor.timeMs);
  const hashes = new Map([[latest.poolOutRef.split("#")[0], latest.poolTimeMs]]);
  for (const row of ids) {
    const timeMs = row.block_time * 1_000;
    if (timeMs > latest.poolTimeMs || (linked && timeMs < anchor.timeMs)) continue;
    if (hashes.size < LIMIT) hashes.set(row.tx_hash, timeMs);
  }
  const rows = await koios<TransactionRow>("tx_info?select=tx_hash,tx_timestamp,absolute_slot,tx_block_index,inputs,outputs", {
    _tx_hashes: [...hashes.keys()], _inputs: true, _assets: true, _scripts: true, _bytecode: true,
  }, "mainnet", options);
  if (rows.length !== hashes.size || rows.some(row => hashes.get(row?.tx_hash) !== row?.tx_timestamp * 1_000)) {
    throw new Error("Incomplete pool transaction details.");
  }
  const points = poolHistory(feed, latest, rows);
  const first = points[0];
  if (!linked || first.output !== anchor.output || first.timeMs !== anchor.timeMs ||
      first.spot !== anchor.spot || first.depth !== anchor.depth) return points;
  return poolAverages([...previous.slice(0, -1), ...points].slice(-LIMIT));
}
