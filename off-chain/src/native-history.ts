import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { core, type IFetcher, mConStr0, serializeData, type UTxO } from "@meshsdk/core";

import { ARCHIVE_CONFIRMATIONS } from "./backfill.js";
import { hasAsset, lovelace, type MarketInput, outRef } from "./ledger.js";
import { decodeFeed, DweltOracle, type NativeFeedDeployment, readNativePrice } from "./oracle.js";
import { PRICE_SCALE, sameAsset } from "./pool.js";
import { historyRows, type HistoryTx } from "./report-history.js";

const HASH = /^[0-9a-f]{64}$/;
const BATCH = 24;
const CURSOR_FILE = "cursor.json";
type OutRef = UTxO["input"];
type Block = { height: number; hash: string };
type FeedInput = Pick<MarketInput, "provider" | "network">;
type ChainProvider = Pick<IFetcher, "get" | "fetchUTxOs"> & {
  post?: (path: string, body: Record<string, unknown>) => Promise<unknown>;
};
type TxInfo = { block: Block; confirmedAtMs: number; inputs: OutRef[] };
type Indexer = "koios" | "blockfrost" | "yaci";
export type NativeHistoryProvider = {
  tip(): Promise<Block>;
  block(height: number): Promise<Block>;
  transactions(after: number, through: number, archivedCount: number): Promise<HistoryTx[]>;
  transaction(row: HistoryTx): Promise<TxInfo>;
  outputs(hash: string): Promise<UTxO[]>;
};

export class NativeHistoryCheckpointChanged extends Error {}

function validRef(ref: OutRef | undefined): ref is OutRef {
  return Boolean(ref && HASH.test(ref.txHash) && Number.isSafeInteger(ref.outputIndex) && ref.outputIndex >= 0);
}

function sameRef(left: OutRef, right: OutRef) {
  return left.txHash === right.txHash && left.outputIndex === right.outputIndex;
}

function block(height: number, hash: string): Block {
  if (!Number.isSafeInteger(height) || height <= 0 || !HASH.test(hash)) {
    throw new Error("The indexer returned an invalid native history block.");
  }
  return { height, hash };
}

export function nativeHistoryIdentity(input: FeedInput, deployment: NativeFeedDeployment) {
  const { registrationSeed, feedName } = deployment;
  if (deployment.feedVersion !== "native" || !validRef(registrationSeed)) {
    throw new Error("A native feed manifest with its registration seed is required.");
  }
  const seed = serializeData(mConStr0([registrationSeed.txHash, registrationSeed.outputIndex]), "Mesh");
  if (core.blake2b.hash(core.HexBlob(seed), 28) !== feedName) {
    throw new Error("The manifest's registration seed does not match its native feed token.");
  }
  const oracle = new DweltOracle({ ...input, deployment });
  const { network, source, windowMs, maxStalenessMs, warmup } = deployment;
  if (sameAsset(source.base, source.quote) || ![windowMs, maxStalenessMs, warmup]
    .every(value => Number.isSafeInteger(value) && value > 0) || warmup > 36) {
    throw new Error("The native feed manifest has invalid assets or read parameters.");
  }
  return { network, address: oracle.address, policyId: oracle.policyId, tokenName: feedName,
    ...(deployment.aggregation && { composite: true }), unit: oracle.policyId + feedName, registrationSeed, base: source.base, quote: source.quote,
    windowMs, maxStalenessMs, warmup, scale: PRICE_SCALE.toString() };
}
type Identity = ReturnType<typeof nativeHistoryIdentity>;

type InputRow = {
  tx_hash: string;
  tx_index?: number;
  output_index?: number;
  collateral?: boolean;
  reference?: boolean;
};
type TxRow = {
  hash?: string;
  tx_hash?: string;
  block_height: number;
  block?: string;
  block_hash?: string;
  block_time?: number;
  tx_timestamp?: number;
  valid_contract?: boolean;
  invalid?: boolean;
  slot?: number;
  inputs?: InputRow[];
};

export function nativeHistoryProvider(
  provider: ChainProvider, indexer: Indexer, feed: Identity, spacingMs = indexer === "yaci" ? 0 : 1_000,
): NativeHistoryProvider {
  let nextRequest = 0;
  async function paced<T>(request: () => Promise<T>) {
    const remaining = nextRequest - Date.now();
    if (remaining > 0) await delay(remaining);
    nextRequest = Date.now() + spacingMs;
    return request();
  }
  const get = (path: string) => paced(() => provider.get(path));
  async function readRows(path: string, after: number) {
    const rows = await get(path).catch(error => {
      if (error?.status === 404 && after === 0) return [];
      throw error;
    });
    try { return historyRows(rows, BATCH); }
    catch (error) { throw new Error("The indexer returned malformed native feed history.", { cause: error }); }
  }
  const readBlock = async (height?: number) => {
    if (indexer !== "koios") {
      const row = await get(`blocks/${height ?? "latest"}`);
      return block(row?.height, row?.hash);
    }
    const path = height === undefined ? "tip" : `blocks?block_height=eq.${height}&limit=1`;
    const [row] = await get(path);
    return block(row?.block_height, row?.hash);
  };
  return {
    tip: () => readBlock(),
    block: (height) => readBlock(height),
    async transactions(after, through, archivedCount) {
      if (indexer === "yaci") {
        // Yaci honors page/order but can ignore Blockfrost from/to filters.
        const batch: HistoryTx[] = [];
        let lastHeight = 0;
        for (let page = Math.floor(archivedCount / BATCH) + 1; ; page++) {
          const rows = await readRows(`assets/${feed.unit}/transactions?order=asc&count=${BATCH}&page=${page}`, after);
          for (const row of rows) {
            if (row.block_height <= lastHeight) throw new Error("Yaci returned duplicate or out-of-order native history.");
            lastHeight = row.block_height;
            if (lastHeight > through) return batch;
            if (lastHeight > after) batch.push(row);
            if (batch.length === BATCH) return batch;
          }
          if (rows.length < BATCH) return batch;
        }
      }
      const path = indexer !== "koios"
        ? `assets/${feed.unit}/transactions?from=${after + 1}&to=${through}&order=asc&count=${BATCH}&page=1`
        : `asset_txs?${new URLSearchParams({
          _asset_policy: feed.policyId, _asset_name: feed.tokenName, _history: "true",
          _after_block_height: String(after), and: `(block_height.gt.${after},block_height.lte.${through})`,
          order: "block_height.asc,tx_hash.asc", limit: String(BATCH),
        })}`;
      return readRows(path, after);
    },
    async transaction(row) {
      const hash = row.tx_hash;
      let details: TxRow;
      let inputs: InputRow[] | undefined;
      if (indexer === "koios") {
        if (!provider.post) throw new Error("The Koios adapter cannot query native transaction inputs.");
        const rows = await paced(() => provider.post!("tx_info", { _tx_hashes: [hash], _inputs: true }));
        if (!Array.isArray(rows) || rows.length !== 1) throw new Error(`Cannot authenticate native transaction ${hash}.`);
        [details] = rows as TxRow[];
        inputs = details.inputs;
      } else {
        details = await get(`txs/${hash}`) as TxRow;
        inputs = (await get(`txs/${hash}/utxos`))?.inputs;
      }
      if (indexer === "yaci") {
        // Yaci's transaction endpoint omits the block hash and time.
        const actual = await get(`blocks/${row.block_height}`);
        if (actual?.height !== row.block_height || !Number.isSafeInteger(details.slot) ||
            details.slot !== actual.slot) throw new Error(`Cannot authenticate the Yaci block for ${hash}.`);
        details = { ...details, block: actual.hash, block_time: actual.time };
      }
      if ((details.hash ?? details.tx_hash) !== hash || details.block_height !== row.block_height ||
          (details.tx_timestamp ?? details.block_time) !== row.block_time || details.valid_contract === false ||
          details.invalid === true || !Array.isArray(inputs)) throw new Error(`Cannot authenticate native transaction ${hash}.`);
      const refs = inputs.filter(input => !input.reference && !input.collateral).map(input => ({
        txHash: input.tx_hash, outputIndex: (input.output_index ?? input.tx_index)!,
      }));
      if (!refs.every(validRef)) throw new Error(`Native transaction ${hash} has malformed inputs.`);
      return { block: block(details.block_height, (details.block ?? details.block_hash)!),
        confirmedAtMs: row.block_time * 1_000, inputs: refs };
    },
    outputs: (hash) => paced(() => provider.fetchUTxOs(hash)),
  };
}

function verifiedState(row: HistoryTx, tx: TxInfo, outputs: UTxO[], feed: Identity, previous?: State) {
  const hash = row.tx_hash;
  const matches = outputs.filter(({ input, output }) => input.txHash === hash && output.address === feed.address &&
    validRef(input) && output.amount.length === 2 && lovelace({ input, output }) > 0n && hasAsset({ input, output }, feed.unit));
  const [utxo] = matches;
  if (matches.length !== 1 || !utxo.output.plutusData || utxo.output.scriptHash || utxo.output.scriptRef) {
    throw new Error(`Could not verify one exact native feed output in transaction ${hash}.`);
  }
  const required = previous?.ref ?? feed.registrationSeed;
  if (!tx.inputs.some(input => sameRef(input, required))) {
    throw new Error(`Native transaction ${hash} does not consume its ${previous ? "predecessor" : "registration seed"}.`);
  }
  const datum = decodeFeed(utxo.output.plutusData);
  const confirmed = BigInt(tx.confirmedAtMs);
  const latestCheckpoint = datum.checkpoints[0];
  const suspended = feed.composite && datum.price === 0n && datum.depth === 0n && datum.pendingPrice === 0n &&
    datum.observations === 0n && datum.cumulative === 0n && datum.checkpoints.length === 1 &&
    latestCheckpoint.time === datum.lastObservationMs && latestCheckpoint.cumulative === 0n;
  if (!sameAsset(datum.base, feed.base) || !sameAsset(datum.quote, feed.quote) ||
      (!suspended && (datum.price <= 0n || datum.pendingPrice <= 0n || datum.depth <= 0n)) ||
      datum.cumulative < 0n || datum.observations < 0n || datum.observations > 36n ||
      datum.lastObservationMs <= 0n || datum.lastObservationUpperMs <= datum.lastObservationMs ||
      confirmed < datum.lastObservationMs || confirmed > datum.lastObservationUpperMs ||
      datum.checkpoints.length > 36 || datum.checkpoints.some((point, index) =>
        point.time <= 0n || point.time > datum.lastObservationMs || point.cumulative < 0n ||
        point.cumulative > datum.cumulative || (index > 0 &&
          (point.time >= datum.checkpoints[index - 1].time || point.cumulative > datum.checkpoints[index - 1].cumulative))) ||
      (!previous && (datum.observations !== 0n || datum.cumulative !== 0n || !latestCheckpoint ||
        latestCheckpoint.time !== datum.lastObservationMs || datum.checkpoints.length !== 1)) ||
      (previous && (datum.lastObservationMs <= BigInt(previous.observationUpperMs) || tx.confirmedAtMs <= previous.confirmedAtMs))) {
    throw new Error(`Native transaction ${hash} has inconsistent feed state or timestamps.`);
  }
  const reading = readNativePrice(datum, feed, confirmed);
  const previousExpiry = previous && BigInt(previous.observedAtMs) + BigInt(feed.maxStalenessMs);
  return {
    transaction: hash, output: outRef(utxo), ref: utxo.input, previousOutput: previous?.output ?? null,
    block: tx.block, confirmedAtMs: tx.confirmedAtMs, observedAtMs: datum.lastObservationMs.toString(),
    observationUpperMs: datum.lastObservationUpperMs.toString(), price: datum.price.toString(),
    samplePrice: datum.pendingPrice.toString(), depth: datum.depth.toString(),
    cumulative: datum.cumulative.toString(), confirmations: Number(datum.observations),
    twapAtConfirmation: reading?.twap.toString() ?? null,
    effectiveWindowMs: reading?.effectiveWindowMs.toString() ?? null,
    continuityReset: Boolean(previous && datum.observations === 0n),
    freshnessGapBefore: previousExpiry && confirmed > previousExpiry
      ? { fromMs: previousExpiry.toString(), toMs: confirmed.toString() } : null,
    datumCbor: utxo.output.plutusData,
  };
}
type State = {
  ref: OutRef; output: string; observedAtMs: string; observationUpperMs: string; confirmedAtMs: number; block: Block;
};
type PublishedState = ReturnType<typeof verifiedState>;
type Cursor = {
  version: 1;
  source: "confirmed-native-feed";
  identity: Identity;
  checkpoint: Block | null;
  segmentCount: number;
  stateCount: number;
  latest: PublishedState | null;
};
type Segment = { index: number; previousHash: string | null; states: PublishedState[] };

const segmentName = (index: number) => `native-states-${String(index).padStart(8, "0")}.json`;

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class NativeFeedArchive {
  constructor(private readonly directory: string, private readonly identity: Identity) {}

  async status(): Promise<Cursor> {
    const saved = await readJson<Cursor>(join(this.directory, CURSOR_FILE));
    if (!saved) {
      return { version: 1, source: "confirmed-native-feed", identity: this.identity, checkpoint: null,
        segmentCount: 0, stateCount: 0, latest: null };
    }
    const last = saved.latest;
    if (saved.version !== 1 || saved.source !== "confirmed-native-feed" ||
        JSON.stringify(saved.identity) !== JSON.stringify(this.identity) ||
        !Number.isSafeInteger(saved.stateCount) || !Number.isSafeInteger(saved.segmentCount) ||
        saved.segmentCount < 0 || saved.stateCount < saved.segmentCount || saved.stateCount > saved.segmentCount * BATCH ||
        (saved.stateCount > 0 ? !last || !saved.checkpoint ||
          last.block.height !== saved.checkpoint.height || last.block.hash !== saved.checkpoint.hash
          : last !== null || saved.checkpoint !== null)) {
      throw new Error("The native archive state is incompatible with this feed or its saved checkpoint.");
    }
    return saved;
  }

  async *states(cursor: Cursor): AsyncGenerator<PublishedState> {
    let count = 0;
    let last: PublishedState | undefined;
    for (let index = 1; index <= cursor.segmentCount; index++) {
      const segment = await this.segment(index);
      if (segment.previousHash !== (last?.block.hash ?? null)) {
        throw new Error(`Missing or inconsistent native archive segment ${index}.`);
      }
      for (const state of segment.states) {
        if (state.previousOutput !== (last?.output ?? null) || state.block.height <= (last?.block.height ?? 0)) {
          throw new Error(`The native states in segment ${index} are out of order.`);
        }
        last = state;
        count++;
        yield state;
      }
    }
    if (count !== cursor.stateCount || (last?.block.hash ?? null) !== (cursor.checkpoint?.hash ?? null) ||
        (last?.output ?? null) !== (cursor.latest?.output ?? null)) {
      throw new Error("The native archive segments do not match their cursor.");
    }
  }

  async tail(maxPoints: number, cursor: Cursor): Promise<PublishedState[]> {
    if (!Number.isSafeInteger(maxPoints) || maxPoints < 0) throw new RangeError("Invalid native archive tail length.");
    const limit = Math.min(maxPoints, cursor.stateCount);
    const result: PublishedState[] = [];
    let expectedHash = cursor.checkpoint?.hash ?? null;
    let newer: PublishedState | undefined;
    let visited = 0;
    for (let index = cursor.segmentCount; index > 0 && result.length < limit; index--) {
      const segment = await this.segment(index);
      const last = segment.states[segment.states.length - 1];
      if (last.block.hash !== expectedHash || (!newer &&
          (last.output !== cursor.latest?.output || last.block.height !== cursor.checkpoint?.height))) {
        throw new Error(`Missing or inconsistent native archive segment ${index}.`);
      }
      for (let position = segment.states.length - 1; position >= 0; position--) {
        const state = segment.states[position];
        if (newer && (newer.previousOutput !== state.output || newer.block.height <= state.block.height)) {
          throw new Error(`The native states in segment ${index} are out of order.`);
        }
        if (result.length < limit) result.push(state);
        newer = state;
        visited++;
      }
      expectedHash = segment.previousHash;
      if (index === 1 ? expectedHash !== null || newer?.previousOutput !== null || visited !== cursor.stateCount
        : expectedHash === null || !HASH.test(expectedHash) || visited + index - 1 > cursor.stateCount) {
        throw new Error("The native archive segments do not match their cursor.");
      }
    }
    if (result.length !== limit) throw new Error("The native archive segments do not match their cursor.");
    return result.reverse();
  }

  private async segment(index: number): Promise<Segment> {
    const segment = await readJson<Segment>(join(this.directory, segmentName(index)));
    if (!segment || segment.index !== index || !Array.isArray(segment.states) ||
        segment.states.length < 1 || segment.states.length > BATCH) {
      throw new Error(`Missing or inconsistent native archive segment ${index}.`);
    }
    return segment;
  }

  // The worker holds an exclusive lock for this directory.
  async sync(provider: NativeHistoryProvider, signal?: AbortSignal) {
    const cursor = await this.status();
    const checked = async (checkpoint: Block) => {
      const actual = await provider.block(checkpoint.height);
      if (actual.height !== checkpoint.height || actual.hash !== checkpoint.hash) {
        throw new NativeHistoryCheckpointChanged(`Native archive checkpoint changed at block ${checkpoint.height}. The saved archive was preserved.`);
      }
    };
    const tip = await provider.tip();
    const safeHeight = tip.height - ARCHIVE_CONFIRMATIONS;
    const after = cursor.checkpoint?.height ?? 0;
    if (cursor.checkpoint) await checked(cursor.checkpoint);
    if (safeHeight <= after) return { added: 0, more: false, safeHeight };
    const rows = await provider.transactions(after, safeHeight, cursor.stateCount);
    if (rows.length > BATCH) throw new Error("The indexer exceeded the native history batch size.");
    let previous = cursor.latest ?? undefined;
    let precedingHeight = after;
    const additions: PublishedState[] = [];
    const hashes = new Set<string>();
    for (const row of rows) {
      signal?.throwIfAborted();
      if (row.block_height <= precedingHeight || row.block_height > safeHeight || hashes.has(row.tx_hash)) {
        throw new Error("The indexer returned duplicate or out-of-order native feed transactions.");
      }
      const tx = await provider.transaction(row);
      if (tx.block.height !== row.block_height) throw new Error("Native transaction block differs from the asset index.");
      const state = verifiedState(row, tx, await provider.outputs(row.tx_hash), this.identity, previous);
      additions.push(state);
      previous = state;
      precedingHeight = row.block_height;
      hashes.add(row.tx_hash);
    }
    const latest = additions.at(-1);
    if (!latest) return { added: 0, more: false, safeHeight };
    const checkpoint = latest.block;
    if (cursor.checkpoint) await checked(cursor.checkpoint);
    await checked(checkpoint);
    const segmentCount = cursor.segmentCount + 1;
    // A crash before the cursor rename leaves only one uncommitted segment.
    // Readers ignore it and the next run re-verifies that batch independently.
    await this.save(segmentName(segmentCount), {
      index: segmentCount, previousHash: cursor.checkpoint?.hash ?? null, states: additions,
    }, signal);
    await this.save(CURSOR_FILE, {
      ...cursor, checkpoint, segmentCount, stateCount: cursor.stateCount + additions.length, latest,
    }, signal);
    return { added: additions.length, more: rows.length === BATCH, safeHeight };
  }

  private async save(filename: string, value: Segment | Cursor, signal?: AbortSignal) {
    const path = join(this.directory, filename);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value) + "\n");
        await file.sync();
      } finally { await file.close(); }
      signal?.throwIfAborted();
      await rename(temporary, path);
      const directory = await open(this.directory, "r");
      try { await directory.sync(); }
      finally { await directory.close(); }
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
}
