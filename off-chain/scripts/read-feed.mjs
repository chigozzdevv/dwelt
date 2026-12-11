import { chainTime, findFxOracle, fxReportStatus, outRef } from "../dist/index.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { demeterPreprodProvider, providerError } from "../dist/node.js";
import { findMarketPublisher } from "../dist/pool-publisher.js";
import { readAdaPublisherEvidence, readMajorUsdPublisherEvidence } from "../dist/usd-publisher.js";
import { preprodFeeds } from "./preprod-feed.mjs";

async function read(pair, feed) {
  const provider = demeterPreprodProvider() ?? new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim() || undefined);
  const { oracle, source } = feed;
  const identity = { network: "preprod", pair, feed };
  if (oracle.pair && oracle.pair !== pair) throw new Error("The configured oracle does not match the requested pair.");
  const current = source === "cardano-pool"
    ? await findMarketPublisher(provider, { ...oracle, pair })
    : await findFxOracle(provider, oracle);
  if (!current) return { ...identity, status: "missing" };
  const now = BigInt(Math.max(Date.now(), await chainTime(provider)));
  const { report, utxo } = current;
  const evidence = "evidence" in current ? current.evidence
    : pair === "ADA/USD" ? readAdaPublisherEvidence(current) : readMajorUsdPublisherEvidence(current, pair);
  return {
    ...identity, status: fxReportStatus(report, oracle.maxAgeMs, now), output: outRef(utxo),
    price: "price" in report ? report.price : report.stableUsdMicros,
    observedAtMs: report.observedAtMs, expiresAtMs: report.expiresAtMs, evidence,
  };
}

try {
  const [pair, extra] = process.argv.slice(2);
  if (extra || (pair && !Object.hasOwn(preprodFeeds, pair))) {
    throw new Error(`Use read-feed.mjs [${Object.keys(preprodFeeds).join(" | ")}].`);
  }
  const result = pair ? await read(pair, preprodFeeds[pair]) : { network: "preprod", feeds: preprodFeeds };
  console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
} catch (error) {
  console.error(providerError(error));
  process.exitCode = 1;
}
