import { koios } from "./chain-reads.js";
import { MAINNET_FEEDS, type MainnetFeed } from "./feed-catalog.js";
import { reservesAt } from "./pool-source.js";
import { DEFAULT_PARAMS } from "./settings.js";

export const MAX_TIP_AGE_MS = 180_000;

export type PoolSample = {
  spot: bigint;
  depth: bigint;
  poolOutRef: string;
  poolTimeMs: number;
  blockHeight: number;
  tipTimeMs: number;
};

type Tip = { block_height?: number; block_no: number; block_time: number };
type PoolOutput = Parameters<typeof reservesAt>[0] & { block_height: number; block_time: number };

function readSample(feed: MainnetFeed, row: PoolOutput, blockHeight: number, tipTime: number): PoolSample | undefined {
  const { source, poolAddress } = feed;
  if (row?.is_spent !== false || row.address !== poolAddress ||
      !Number.isSafeInteger(row.block_height) || row.block_height <= 0 || row.block_height > blockHeight ||
      !Number.isSafeInteger(row.block_time) || row.block_time <= 0 || row.block_time > tipTime ||
      !Array.isArray(row.asset_list) || !row.asset_list.some(asset =>
        asset?.policy_id === source.authPolicy && asset.asset_name === source.lpName)) return;

  const reserves = reservesAt(row, { ...source, address: poolAddress, protocol: "minswap-v2" });
  if (!reserves || reserves.quoteReserve < BigInt(DEFAULT_PARAMS.minDepth)) return;
  return {
    spot: reserves.price, depth: reserves.quoteReserve, poolOutRef: `${row.tx_hash}#${row.tx_index}`,
    poolTimeMs: row.block_time * 1_000, blockHeight, tipTimeMs: tipTime * 1_000,
  };
}

export async function readMainnetPools(): Promise<Map<string, PoolSample>> {
  const path = `asset_utxos?is_spent=eq.false&address=eq.${MAINNET_FEEDS[0].poolAddress}`;
  const options = { signal: AbortSignal.timeout(18_000), retry: true };
  const rows = await koios<PoolOutput>(path, {
    _asset_list: MAINNET_FEEDS.map(({ source }) => [source.authPolicy, source.lpName]),
    _extended: true,
  }, "mainnet", options);
  const tips = await koios<Tip>("tip", undefined, "mainnet", options);
  const tip = tips[0];
  const blockHeight = tip?.block_height ?? tip?.block_no;
  const age = Date.now() - tip?.block_time * 1_000;
  if (tips.length !== 1 || !Number.isSafeInteger(blockHeight) || blockHeight <= 0 ||
      !Number.isSafeInteger(tip?.block_time) || age < 0 || age > MAX_TIP_AGE_MS) {
    throw new Error("Koios returned a stale or invalid mainnet tip.");
  }

  const samples = new Map<string, PoolSample>();
  for (const feed of MAINNET_FEEDS) {
    const matches = rows.map(row => readSample(feed, row, blockHeight, tip.block_time)).filter(sample => sample != null);
    if (matches.length === 1) samples.set(feed.baseSymbol, matches[0]);
  }
  return samples;
}
