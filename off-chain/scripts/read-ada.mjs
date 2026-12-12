import { parseArgs } from "node:util";
import { chainTime, findFxOracle, fxReportStatus, outRef } from "../dist/index.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { demeterPreprodProvider, providerError } from "../dist/node.js";
import { chronologically, historyReader, readAdaHistory } from "../dist/report-history.js";
import { readAdaPublisherEvidence } from "../dist/usd-publisher.js";
import { preprodAdaFeed as feed, preprodAdaFirstTransaction } from "./preprod-feed.mjs";

const TX_HASH = /^[0-9a-f]{64}$/;

async function main() {
  const { values } = parseArgs({ options: { history: { type: "boolean" }, through: { type: "string" } } });
  if (values.through && (!values.history || !TX_HASH.test(values.through))) {
    throw new Error("Use --history --through <confirmed ADA/USD transaction hash>.");
  }
  const provider = demeterPreprodProvider() ?? new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim() || undefined);
  if (values.history && values.through) return readAdaHistory(provider, feed, preprodAdaFirstTransaction, values.through);

  const current = await findFxOracle(provider, feed);
  if (!current) throw new Error("No confirmed ADA/USD report is available.");
  if (values.history) return readAdaHistory(provider, feed, preprodAdaFirstTransaction, current.utxo.input.txHash);

  const tip = await chainTime(provider);
  const reader = historyReader(provider, feed);
  const history = [];
  for (const row of await reader.page("desc", 6, 1)) history.push(await reader.report(row));
  return {
    network: "preprod", pair: "ADA/USD", feed,
    status: fxReportStatus(current.report, feed.maxAgeMs, BigInt(Math.max(tip, Date.now()))),
    latest: { output: outRef(current.utxo), ...current.report, sourceTrades: readAdaPublisherEvidence(current) },
    history: chronologically(history),
  };
}

try {
  const result = await main();
  console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
} catch (error) {
  console.error(providerError(error));
  process.exitCode = 1;
}
