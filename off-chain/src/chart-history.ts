import { setTimeout as delay } from "node:timers/promises";
import { DirectOracle } from "./direct-oracle.js";
import { chainTime, outRef, type MarketInput } from "./ledger.js";
import type { DirectMarketDeployment } from "./oracle.js";
import { chronologically, historyReader, type HistoryTx, type Publication } from "./report-history.js";

const PAGE_SIZE = 60;
const MAX_PAGES = 6;
const ARCHIVE_WINDOW_SECONDS = 12 * 60 * 60;
type Input = MarketInput & { deployment: DirectMarketDeployment };
type ChartNetwork = "devnet" | "preprod" | "preview";

export type DweltChartReport = {
  confirmedAtMs: number;
  observedAtMs: number;
  expiresAtMs: number;
  usdMicros: number;
  output: string;
};
export type DweltHistorySnapshot = {
  kind: "dwelt-published-history";
  network: ChartNetwork;
  policyId: string;
  fetchedAtMs: number;
  stale: boolean;
  reports: DweltChartReport[];
};

function safeNumber(value: bigint) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid numeric value in a confirmed Dwelt report.");
  return number;
}

function chartReport(report: Publication, maxAgeMs: number): DweltChartReport {
  const marketExpiry = report.observedAtMs + BigInt(maxAgeMs);
  const expiry = report.expiresAtMs < marketExpiry ? report.expiresAtMs : marketExpiry;
  return {
    confirmedAtMs: safeNumber(report.confirmedAtMs), observedAtMs: safeNumber(report.observedAtMs),
    expiresAtMs: safeNumber(expiry), usdMicros: safeNumber(report.stableUsdMicros), output: report.output,
  };
}

export function dweltHistoryCache(
  connect: () => Promise<Input>, network: ChartNetwork, now = Date.now, wait = delay,
) {
  let connection: (Input & { oracle: DirectOracle }) | undefined;
  let available = 0;
  let pending: Promise<DweltHistorySnapshot> | undefined;
  let saved = new Map<string, { row: HistoryTx; value: Publication }>();
  const local = network === "devnet";

  async function refresh(): Promise<DweltHistorySnapshot> {
    if (!connection) {
      const input = await connect();
      const name = typeof input.network === "string" ? input.network : input.network.name;
      if (name !== network || input.deployment.network !== network) throw new Error("Dwelt history network mismatch.");
      connection = { ...input, oracle: new DirectOracle(input) };
    }
    const { provider, deployment, oracle } = connection;
    const { feed } = deployment;
    const [current, tip] = await Promise.all([oracle.current(), chainTime(provider)]);
    const latest = current.utxo.input.txHash;
    const reader = historyReader(provider, { ...feed, maxAgeMs: Number.MAX_SAFE_INTEGER }, wait, local ? 0 : 250);
    const rows: HistoryTx[] = [];
    const visited = new Set<string>();
    let oldestAllowed = 0;
    let anchorHeight = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const pageRows = await reader.page("desc", PAGE_SIZE, page);
      if (page === 1) {
        const anchor = pageRows.find(row => row.tx_hash === latest);
        if (!anchor) throw new Error("The archive has not indexed the active Dwelt report.");
        anchorHeight = anchor.block_height;
        oldestAllowed = anchor.block_time - ARCHIVE_WINDOW_SECONDS;
      }
      for (const row of pageRows) {
        if (row.block_height > anchorHeight || row.block_time < oldestAllowed ||
            row.block_time * 1_000 > tip || visited.has(row.tx_hash)) continue;
        visited.add(row.tx_hash);
        rows.push(row);
      }
      if (pageRows.length < PAGE_SIZE || pageRows.some(row => row.block_time < oldestAllowed)) break;
    }

    let allowance = local ? 180 : 18;
    const selected: HistoryTx[] = [];
    for (const row of rows) {
      const cached = saved.get(row.tx_hash);
      if (!cached || cached.row.block_height !== row.block_height || cached.row.block_time !== row.block_time) {
        if (allowance === 0) break;
        allowance--;
      }
      selected.push(row);
    }
    const staged = new Map<string, { row: HistoryTx; value: Publication }>();
    const batchSize = local ? 8 : 1;
    async function load(row: HistoryTx) {
      const cached = saved.get(row.tx_hash);
      if (cached?.row.block_time === row.block_time && cached.row.block_height === row.block_height) return cached.value;
      const value = await reader.report(row);
      if (!local) await wait(250);
      const tx: { hash?: string; block_height?: number; block_time?: number; valid_contract?: boolean; invalid?: boolean } =
        await provider.get(`txs/${row.tx_hash}`);
      if (tx?.hash !== row.tx_hash || tx.block_height !== row.block_height ||
          (tx.block_time !== undefined && tx.block_time !== row.block_time) ||
          tx.invalid === true || tx.valid_contract === false || (tx.valid_contract !== true && tx.invalid !== false)) {
        throw new Error("The archive transaction is not a confirmed valid Dwelt publication.");
      }
      return value;
    }
    for (let offset = 0; offset < selected.length; offset += batchSize) {
      const group = selected.slice(offset, offset + batchSize);
      const values = await Promise.all(group.map(load));
      group.forEach((row, index) => staged.set(row.tx_hash, { row, value: values[index] }));
    }

    const reports = chronologically([...staged.values()].map(entry => entry.value));
    const last = reports.at(-1);
    if (!last || last.output !== outRef(current.utxo) || last.observedAtMs !== current.report.observedAtMs ||
        last.expiresAtMs !== current.report.expiresAtMs || last.stableUsdMicros !== current.report.stableUsdMicros ||
        reports.some((report, index) => index > 0 &&
          (report.observedAtMs <= reports[index - 1].observedAtMs || report.confirmedAtMs < reports[index - 1].confirmedAtMs))) {
      throw new Error("Dwelt history disagrees with the current authenticated report.");
    }
    const values = reports.map(report => chartReport(report, feed.maxAgeMs));
    saved = staged;
    return {
      kind: "dwelt-published-history", network, policyId: feed.policyId, fetchedAtMs: now(), stale: false,
      reports: values,
    };
  }

  return () => {
    if (pending && now() < available) return pending;
    available = Number.POSITIVE_INFINITY;
    pending = refresh().finally(() => { available = now() + (local ? 5_000 : 15_000); });
    return pending;
  };
}
