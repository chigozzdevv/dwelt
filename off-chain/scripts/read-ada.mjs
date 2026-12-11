import { chainTime, decodeFxReport, findFxOracle, fxReportStatus, outRef } from "../dist/index.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { readAdaPublisherEvidence } from "../dist/usd-publisher.js";

const feed = {
  address: "addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6",
  policyId: "01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6",
  tokenName: "4144",
  maxAgeMs: 120_000,
};
const provider = new KoiosPreprodProvider();
const unit = feed.policyId + feed.tokenName;
const [current, tip, transactions] = await Promise.all([
  findFxOracle(provider, feed),
  chainTime(provider),
  provider.get(`assets/${unit}/transactions?order=desc&count=6&page=1`),
]);
if (!current) throw new Error("No confirmed ADA/USD report is available.");

const sourceTrades = readAdaPublisherEvidence(current);
const status = fxReportStatus(current.report, feed.maxAgeMs, BigInt(Math.max(tip, Date.now())));
const history = [];
for (const { tx_hash: hash } of transactions) {
  const outputs = await provider.fetchUTxOs(hash);
  const published = outputs.find(({ input, output }) => input.txHash === hash && output.address === feed.address &&
    output.amount.some(asset => asset.unit === unit && asset.quantity === "1"));
  if (published?.output.plutusData) {
    history.push({ output: outRef(published), ...decodeFxReport(published.output.plutusData) });
  }
}

const result = {
  network: "preprod", pair: "ADA/USD", feed, status,
  latest: { output: outRef(current.utxo), ...current.report, sourceTrades },
  history,
};
console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
