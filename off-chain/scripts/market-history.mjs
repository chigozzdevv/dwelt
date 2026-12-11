import { parseArgs } from "node:util";

const MINUTE_MS = 60_000;
const MAX_RANGE_MS = 7 * 24 * 60 * MINUTE_MS;
const USAGE = "node off-chain/scripts/market-history.mjs --from YYYY-MM-DDTHH:MM:00Z --to YYYY-MM-DDTHH:MM:00Z";

function minuteBoundary(input, flag) {
  const time = Date.parse(input);
  if (!Number.isFinite(time) || time % MINUTE_MS ||
      new Date(time).toISOString() !== input.replace(/(?:\.000)?Z$/, ".000Z")) {
    throw new Error(`${flag} must be an exact UTC minute in ISO 8601 format.`);
  }
  return time;
}

try {
  const { values } = parseArgs({
    options: { from: { type: "string" }, to: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) {
    console.log(USAGE);
  } else {
    const from = minuteBoundary(values.from, "--from");
    const to = minuteBoundary(values.to, "--to");
    const lastClosedMinute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
    if (from >= to || to > lastClosedMinute || to - from > MAX_RANGE_MS) {
      throw new Error("Choose a nonempty range of closed one-minute candles, up to seven days.");
    }
    const { readCoinbaseCandles } = await import("../dist/market-history.js");
    const candles = (await readCoinbaseCandles(from, to, 60)).map(({ closed, ...candle }) => candle);
    console.log(JSON.stringify({
      kind: "exchange-market-history", venue: "coinbase", pair: "ADA/USD", intervalSeconds: 60,
      from: new Date(from).toISOString(), to: new Date(to).toISOString(), candles,
    }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
