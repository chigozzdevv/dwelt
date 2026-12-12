import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DweltOracle } from "../dist/oracle.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { feedSources } from "../dist/feed-failover.js";
import { createProvider, loadEnv, providerError, providerName, resolveNetwork } from "../dist/node.js";

const file = process.argv[2];
if (!file || process.argv.length !== 3) throw new Error("Use monitor-feed.mjs <native-feed.json>.");
const deployment = JSON.parse(readFileSync(file, "utf8"));
const env = loadEnv(undefined, false);
if (!env.ok) throw new Error(env.missing.join(", "));
const provider = createProvider(env.env.provider);
const network = await resolveNetwork(env.env, provider);
const oracle = new DweltOracle({ provider, network, deployment });
const backup = deployment.network === "preprod" && env.env.provider.kind === "blockfrost"
  ? new DweltOracle({ provider: new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim() || undefined), network, deployment })
  : undefined;
const fromSource = feedSources(oracle, backup);
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
let last;
let intervalMs = 15_000;

while (!stop.signal.aborted) {
  try {
    const { reading, source } = await fromSource(async selected => ({
      reading: await selected.read({ includePoolSpot: false }),
      source: selected === oracle ? providerName(env.env.provider) : "koios",
    }));
    intervalMs = 15_000;
    const ageMs = Date.now() - Number(reading.lastObservationMs);
    const status = ageMs > deployment.maxStalenessMs ? "stale" : reading.status;
    const identity = `${status}:${reading.feedOutRef}:${source}`;
    if (identity !== last) {
      console.log(JSON.stringify({ event: "native-feed-health", status, output: reading.feedOutRef,
        provider: source,
        pools: reading.sources?.map(({ protocol, status, changedAfter }) =>
          ({ protocol, status, changedAfterMs: Number(changedAfter) || null })),
        observationAgeMs: ageMs, confirmations: reading.observations.toString(),
        effectiveWindowMs: reading.effectiveWindowMs?.toString() ?? null }));
      last = identity;
    }
  } catch (error) {
    if (last !== "unavailable") console.error(JSON.stringify({
      event: "native-feed-health", status: "unavailable", message: providerError(error),
    }));
    last = "unavailable";
    intervalMs = Math.min(backup ? 30_000 : 300_000, intervalMs * 2);
  }
  try { await delay(intervalMs, undefined, { signal: stop.signal }); }
  catch (error) { if (!stop.signal.aborted) throw error; }
}
