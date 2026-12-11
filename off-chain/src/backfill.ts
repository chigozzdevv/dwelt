import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { IFetcher } from "@meshsdk/core";
import type { FxOracle } from "./fx.js";
import { chronologically, historyReader, historyRows, type Publication } from "./report-history.js";

export const ARCHIVE_CONFIRMATIONS = 12;
const BATCH_SIZE = 48;
const HASH = /^[0-9a-f]{64}$/;

type Provider = Pick<IFetcher, "get" | "fetchUTxOs">;
type Indexer = "koios" | "blockfrost";
type Feed = Pick<FxOracle, "address" | "policyId" | "tokenName" | "maxAgeMs">;
type Block = { height: number; hash: string };
type StoreReport = ReturnType<typeof storedReport>;
type Cursor = {
  version: 1;
  source: "confirmed-dwelt-reports";
  network: "preprod";
  pair: "ADA/USD";
  feed: Feed;
  firstTransaction: string;
  confirmationDepth: number;
  checkpoint: Block | null;
  segmentCount: number;
  reportCount: number;
  latest: StoreReport | null;
};
type Segment = { previousHash: string | null; checkpoint: Block; reports: StoreReport[] };

function storedReport(report: Publication) {
  return {
    ...report,
    stableUsdMicros: report.stableUsdMicros.toString(),
    observedAtMs: report.observedAtMs.toString(),
    confirmedAtMs: report.confirmedAtMs.toString(),
    expiresAtMs: report.expiresAtMs.toString(),
    sourceTrades: report.sourceTrades.map(trade => ({
      ...trade, observedAtMs: trade.observedAtMs.toString(), usdMicros: trade.usdMicros.toString(),
    })),
  };
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJson(state: string, name: string, value: Cursor | Segment) {
  const temporary = join(state, `.${name}.${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(state, name));
    const directory = await open(state, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

function segmentName(sequence: number) {
  return `reports-${String(sequence).padStart(8, "0")}.json`;
}

function blockFrom(response: { height?: number; block_height?: number; hash?: string } | undefined): Block {
  const height = response?.block_height ?? response?.height ?? 0;
  const hash = response?.hash;
  if (!Number.isSafeInteger(height) || height < 1 || typeof hash !== "string" || !HASH.test(hash)) {
    throw new Error("The indexer did not return the expected Preprod block.");
  }
  return { height, hash };
}

export class AdaArchive {
  private readonly initialCursor: Cursor;

  constructor(private readonly state: string, feed: Feed, firstTransaction: string,
    private readonly indexer: Indexer = "koios",
  ) {
    this.initialCursor = {
      version: 1, source: "confirmed-dwelt-reports", network: "preprod", pair: "ADA/USD",
      feed, firstTransaction, confirmationDepth: ARCHIVE_CONFIRMATIONS,
      checkpoint: null, segmentCount: 0, reportCount: 0, latest: null,
    };
  }

  async status(): Promise<Cursor> {
    const cursor = await readJson<Cursor>(join(this.state, "cursor.json")) ?? this.initialCursor;
    if (cursor.version !== 1 || cursor.firstTransaction !== this.initialCursor.firstTransaction ||
        cursor.feed.address !== this.initialCursor.feed.address || cursor.feed.policyId !== this.initialCursor.feed.policyId ||
        cursor.feed.tokenName !== this.initialCursor.feed.tokenName || cursor.feed.maxAgeMs !== this.initialCursor.feed.maxAgeMs ||
        cursor.confirmationDepth !== ARCHIVE_CONFIRMATIONS) {
      throw new Error("The archive state belongs to a different feed or version.");
    }
    return cursor;
  }

  async *reports(cursor: Cursor): AsyncGenerator<StoreReport> {
    let count = 0;
    for (let sequence = 1; sequence <= cursor.segmentCount; sequence++) {
      const segment = await readJson<Segment>(join(this.state, segmentName(sequence)));
      if (!segment?.reports?.length) throw new Error(`Missing or invalid ADA/USD archive segment ${sequence}.`);
      for (const report of segment.reports) {
        count++;
        yield report;
      }
    }
    if (count !== cursor.reportCount) throw new Error("The ADA/USD archive does not match its report count.");
  }

  private async indexedBlock(provider: Provider, height: number): Promise<Block> {
    const block = this.indexer === "blockfrost" ? blockFrom(await provider.get(`blocks/${height}`))
      : blockFrom((await provider.get(`blocks?block_height=eq.${height}&limit=1`))?.[0]);
    if (block.height !== height) throw new Error("The indexer returned an unexpected archive checkpoint height.");
    return block;
  }

  private async verifyCheckpoint(provider: Provider, checkpoint: Block) {
    const indexed = await this.indexedBlock(provider, checkpoint.height);
    if (indexed.hash !== checkpoint.hash) {
      throw new Error(`Preprod archive checkpoint changed at block ${checkpoint.height}. The durable archive was preserved.`);
    }
  }

  private async commit(cursor: Cursor, segment: Segment, newSegment: boolean, signal?: AbortSignal) {
    const sequence = cursor.segmentCount + Number(segment.reports.length > 0);
    signal?.throwIfAborted();
    if (newSegment && segment.reports.length) await writeJson(this.state, segmentName(sequence), segment);
    await writeJson(this.state, "cursor.json", {
      ...cursor, checkpoint: segment.checkpoint, segmentCount: sequence,
      reportCount: cursor.reportCount + segment.reports.length, latest: segment.reports.at(-1) ?? cursor.latest,
    });
  }

  // Call with the worker's exclusive state-directory lock held.
  async sync(source: Provider, signal?: AbortSignal, wait = (ms: number) => delay(ms, undefined, { signal })) {
    let nextRequest = 0;
    async function paced<T>(request: () => Promise<T>) {
      signal?.throwIfAborted();
      const spacing = nextRequest - Date.now();
      if (spacing > 0) await wait(spacing);
      nextRequest = Date.now() + 1_000;
      return request();
    }
    const provider: Provider = {
      get: (path) => paced(() => source.get(path)),
      fetchUTxOs: (hash, index) => paced(() => source.fetchUTxOs(hash, index)),
    };
    let cursor = await this.status();
    const tip = this.indexer === "blockfrost" ? blockFrom(await provider.get("blocks/latest"))
      : blockFrom((await provider.get("tip"))?.[0]);
    const safeHeight = tip.height - ARCHIVE_CONFIRMATIONS;
    if (cursor.checkpoint && cursor.checkpoint.height > tip.height) {
      throw new Error("The indexed tip is behind the saved ADA/USD archive checkpoint.");
    }
    if (cursor.checkpoint) await this.verifyCheckpoint(provider, cursor.checkpoint);

    const pending = await readJson<Segment>(join(this.state, segmentName(cursor.segmentCount + 1)));
    if (pending) {
      if (pending.previousHash !== (cursor.checkpoint?.hash ?? null) || !pending.reports.length ||
          pending.checkpoint.height <= (cursor.checkpoint?.height ?? 0)) {
        throw new Error("The incomplete ADA/USD archive commit does not match its checkpoint.");
      }
      if (safeHeight < pending.checkpoint.height) return { added: 0, more: false };
      await this.verifyCheckpoint(provider, pending.checkpoint);
      await this.commit(cursor, pending, false, signal);
      cursor = await this.status();
    }
    const previous = cursor.checkpoint?.height ?? 0;
    if (safeHeight <= previous) return { added: pending?.reports.length ?? 0, more: false };

    const { feed } = cursor;
    const path = this.indexer === "blockfrost"
      ? `assets/${feed.policyId}${feed.tokenName}/transactions?from=${previous + 1}&to=${safeHeight}&order=asc&count=${BATCH_SIZE + 1}&page=1`
      : `asset_txs?${new URLSearchParams({
        _asset_policy: feed.policyId, _asset_name: feed.tokenName, _history: "true",
        _after_block_height: String(previous + 1), block_height: `lte.${safeHeight}`,
        order: "block_height.asc,tx_hash.asc", limit: String(BATCH_SIZE + 1),
      })}`;
    const rows = historyRows(await provider.get(path), BATCH_SIZE + 1);
    if (rows.some((row, index) => row.block_height <= previous || row.block_height > safeHeight ||
        (index > 0 && row.block_height < rows[index - 1].block_height)) ||
        new Set(rows.map(row => row.tx_hash)).size !== rows.length) {
      throw new Error("The indexer returned an inconsistent ADA/USD archive batch.");
    }
    if (!cursor.reportCount && !rows.length) return { added: 0, more: false };
    const overflowingBlock = rows[BATCH_SIZE]?.block_height;
    if (overflowingBlock !== undefined && overflowingBlock === rows[0].block_height) {
      throw new Error("A Preprod block exceeds the ADA/USD archive batch size.");
    }
    const checkpointHeight = overflowingBlock === undefined ? safeHeight : overflowingBlock - 1;
    if (checkpointHeight <= previous) throw new Error("A Preprod block exceeds the ADA/USD archive batch size.");

    const checkpoint = await this.indexedBlock(provider, checkpointHeight);
    const reader = historyReader(provider, feed, wait, 0);
    const publications: Publication[] = [];
    for (const entry of rows) {
      if (entry.block_height > checkpointHeight) break;
      signal?.throwIfAborted();
      publications.push(await reader.report(entry));
    }
    const reports = chronologically(publications).map(storedReport);
    if (!cursor.reportCount && reports[0]?.transaction !== cursor.firstTransaction) {
      throw new Error("The indexed archive batch does not start at the feed's inception.");
    }
    let last = cursor.latest;
    for (const report of reports) {
      if (last && (BigInt(report.observedAtMs) <= BigInt(last.observedAtMs) ||
          BigInt(report.confirmedAtMs) < BigInt(last.confirmedAtMs))) {
        throw new Error("A Preprod report is out of order in the ADA/USD archive.");
      }
      last = report;
    }
    if (reports.length) await this.verifyCheckpoint(provider, checkpoint);
    await this.commit(cursor, { previousHash: cursor.checkpoint?.hash ?? null, checkpoint, reports }, true, signal);
    return { added: reports.length + (pending?.reports.length ?? 0), more: checkpointHeight < safeHeight };
  }
}
