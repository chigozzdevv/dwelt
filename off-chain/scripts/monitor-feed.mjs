import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DweltOracle } from "../dist/oracle.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { createProvider, loadEnv, providerError, resolveNetwork } from "../dist/node.js";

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
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
let last;
let backupUntil = 0;
let intervalMs = 15_000;

while (!stop.signal.aborted) {
  try {
    let usedBackup = Boolean(backup && Date.now() < backupUntil);
    let reading;
    try { reading = await (usedBackup ? backup : oracle).read({ includePoolSpot: false }); }
    catch (error) {
      if (!backup) throw error;
      if (usedBackup) {
        reading = await oracle.read({ includePoolSpot: false });
        usedBackup = false;
        backupUntil = 0;
      } else {
        reading = await backup.read({ includePoolSpot: false });
        usedBackup = true;
        backupUntil = Date.now() + 300_000;
      }
    }
    intervalMs = 15_000;
    const ageMs = Date.now() - Number(reading.lastObservationMs);
    const status = ageMs > deployment.maxStalenessMs ? "stale" : reading.status;
    const identity = `${status}:${reading.feedOutRef}:${usedBackup}`;
    if (identity !== last) {
      console.log(JSON.stringify({ event: "native-feed-health", status, output: reading.feedOutRef,
        provider: usedBackup ? "koios" : env.env.provider.kind,
        observationAgeMs: ageMs, confirmations: reading.observations.toString(),
        effectiveWindowMs: reading.effectiveWindowMs?.toString() ?? null }));
      last = identity;
    }
  } catch (error) {
    if (last !== "unavailable") console.error(JSON.stringify({
      event: "native-feed-health", status: "unavailable", message: providerError(error),
    }));
    last = "unavailable";
    intervalMs = Math.min(300_000, Math.max(60_000, intervalMs * 2));
  }
  try { await delay(intervalMs, undefined, { signal: stop.signal }); }
  catch (error) { if (!stop.signal.aborted) throw error; }
}
