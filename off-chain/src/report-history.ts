import { setTimeout as delay } from "node:timers/promises";
import type { IFetcher } from "@meshsdk/core";
import { decodeFxReport, fxReportStatus, type FxOracle } from "./fx.js";
import { hasAsset, lovelace, outRef } from "./ledger.js";
import { readAdaPublisherEvidence } from "./usd-publisher.js";

const PAGE_SIZE = 100;
const TX_HASH = /^[0-9a-f]{64}$/;
const iso = (timestamp: bigint) => new Date(Number(timestamp)).toISOString();

type HistoryProvider = Pick<IFetcher, "get" | "fetchUTxOs">;
type HistoryFeed = Pick<FxOracle, "address" | "policyId" | "tokenName" | "maxAgeMs">;
export type HistoryTx = { tx_hash: string; block_height: number; block_time: number };
type Wait = (milliseconds: number) => Promise<unknown>;

export function historyRows(rows: unknown, count: number): HistoryTx[] {
  if (!Array.isArray(rows) || rows.length > count || rows.some(row =>
    !TX_HASH.test(row?.tx_hash) || !Number.isSafeInteger(row.block_time) || row.block_time <= 0 ||
    !Number.isSafeInteger(row.block_height) || row.block_height <= 0
  )) throw new Error("The indexer returned malformed ADA/USD transaction history.");
  return rows as HistoryTx[];
}

export function historyReader(provider: HistoryProvider, feed: HistoryFeed, wait: Wait = delay, spacingMs = 250) {
  const unit = feed.policyId + feed.tokenName;
  async function paced<T>(request: () => Promise<T>): Promise<T> {
    if (spacingMs > 0) await wait(spacingMs);
    try {
      return await request();
    } catch (error) {
      if ((error as { status?: number })?.status === 429) throw error;
      await wait(1_500);
      return request();
    }
  }
  return {
    async page(order: "asc" | "desc", count: number, page: number) {
      const rows = await paced(() => provider.get(`assets/${unit}/transactions?order=${order}&count=${count}&page=${page}`));
      return historyRows(rows, count);
    },
    async report({ tx_hash: hash, block_time: time }: HistoryTx) {
      const outputs = await paced(() => provider.fetchUTxOs(hash));
      const matches = outputs.filter(utxo => utxo.input.txHash === hash && utxo.output.address === feed.address &&
        utxo.output.amount.length === 2 && lovelace(utxo) > 0n && hasAsset(utxo, unit));
      const [utxo] = matches;
      if (matches.length !== 1 || !utxo.output.plutusData || utxo.output.scriptHash || utxo.output.scriptRef) {
        throw new Error(`Could not verify the ADA/USD output for transaction ${hash}.`);
      }
      const report = decodeFxReport(utxo.output.plutusData);
      const confirmedAtMs = BigInt(time) * 1_000n;
      if (report.expiresAtMs - report.observedAtMs > BigInt(feed.maxAgeMs) ||
          fxReportStatus(report, feed.maxAgeMs, confirmedAtMs) !== "live") {
        throw new Error(`The ADA/USD report in ${hash} is inconsistent with its block time.`);
      }
      return {
        transaction: hash, output: outRef(utxo), ...report, confirmedAtMs,
        observedAt: iso(report.observedAtMs), confirmedAt: iso(confirmedAtMs), expiresAt: iso(report.expiresAtMs),
        sourceTrades: readAdaPublisherEvidence({ utxo, report }),
      };
    },
  };
}

export type Publication = Awaited<ReturnType<ReturnType<typeof historyReader>["report"]>>;

export function chronologically(reports: Publication[]) {
  return reports.sort((a, b) => Number(a.observedAtMs - b.observedAtMs));
}

export async function readAdaHistory(
  provider: HistoryProvider, feed: HistoryFeed, firstTransaction: string, through: string, wait: Wait = delay,
) {
  const reader = historyReader(provider, feed, wait);
  const transactions = new Map<string, HistoryTx>();
  let anchor: HistoryTx | undefined;
  let latestBlock = 0;
  for (let page = 1; ; page++) {
    const rows = await reader.page("asc", PAGE_SIZE, page);
    const count = transactions.size;
    for (const row of rows) {
      const existing = transactions.get(row.tx_hash);
      if (existing) {
        if (existing.block_height !== row.block_height || existing.block_time !== row.block_time) {
          throw new Error("The indexer returned conflicting ADA/USD transaction data.");
        }
        continue;
      }
      if (row.block_height < latestBlock) throw new Error("The indexer returned out-of-order ADA/USD transaction history.");
      latestBlock = row.block_height;
      transactions.set(row.tx_hash, row);
    }
    anchor ??= transactions.get(through);
    if (rows.length < PAGE_SIZE || (anchor && latestBlock > anchor.block_height)) break;
    if (transactions.size === count) throw new Error("The indexer repeated a page of ADA/USD transaction history.");
  }
  if (!transactions.has(firstTransaction)) throw new Error("The indexer did not return the feed's inception.");
  if (!anchor) throw new Error(`The indexer did not return the requested anchor transaction ${through}.`);

  const reports = [];
  for (const row of transactions.values()) {
    if (row.block_height <= anchor.block_height) reports.push(await reader.report(row));
  }
  chronologically(reports);
  const history = reports.slice(0, reports.findIndex(report => report.transaction === through) + 1);
  if (history[0]?.transaction !== firstTransaction) throw new Error("Could not verify ADA/USD history from inception.");

  const gaps = [];
  for (let index = 1; index < history.length; index++) {
    const previous = history[index - 1];
    const next = history[index];
    if (next.observedAtMs <= previous.observedAtMs || next.confirmedAtMs < previous.confirmedAtMs) {
      throw new Error(`Out-of-order ADA/USD publication ${next.transaction}.`);
    }
    if (next.confirmedAtMs > previous.expiresAtMs) gaps.push({
      from: previous.expiresAt, to: next.confirmedAt,
      durationMs: next.confirmedAtMs - previous.expiresAtMs,
      afterTransaction: previous.transaction, nextTransaction: next.transaction,
    });
  }
  return {
    source: "confirmed-dwelt-reports", network: "preprod", pair: "ADA/USD", feed,
    through: { transaction: through, confirmedAt: history[history.length - 1].confirmedAt },
    reportCount: history.length, gaps, history,
  };
}
