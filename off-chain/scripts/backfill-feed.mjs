import { spawn } from "node:child_process";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { NativeFeedArchive, nativeHistoryIdentity, nativeHistoryProvider } from "../dist/native-history.js";
import { createProvider, loadEnv, providerError, resolveNetwork } from "../dist/node.js";

async function lockArchive(directory, stop) {
  const path = join(directory, "writer.lock");
  await (await open(path, "a", 0o600)).close();
  const darwin = process.platform === "darwin";
  const args = darwin ? ["-kns", "-t", "0", path] : ["-n", path];
  const lock = spawn(darwin ? "lockf" : "flock", [...args, "sh", "-c", "printf 'locked\n'; cat >/dev/null"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    lock.once("error", reject);
    lock.once("exit", () => reject(new Error("The native archive is locked by another writer.")));
    lock.stdout.once("data", resolve);
  });
  let releasing = false;
  const finished = new Promise(resolve => lock.once("exit", () => {
    if (!releasing) stop.abort(new Error("The native archive lost its writer lock."));
    resolve();
  }));
  return async () => {
    releasing = true;
    if (lock.exitCode === null && lock.signalCode === null) lock.stdin.end();
    await finished;
  };
}

function write(chunk) {
  return new Promise((resolve, reject) => process.stdout.write(chunk, error => error ? reject(error) : resolve()));
}

async function exportHistory(archive, cursor) {
  await write(JSON.stringify(cursor).slice(0, -1) + ',"history":[');
  let separator = "";
  for await (const state of archive.states(cursor)) {
    await write(separator + JSON.stringify(state));
    separator = ",\n";
  }
  await write("]}\n");
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: "string" }, state: { type: "string" }, once: { type: "boolean" },
    status: { type: "boolean" }, export: { type: "boolean" },
  } });
  if (!values.manifest || !values.state || [values.once, values.status, values.export].filter(Boolean).length > 1) {
    throw new Error("Use backfill-feed.mjs --manifest <feed.json> --state <directory> [--once | --status | --export].");
  }
  const deployment = JSON.parse(await readFile(values.manifest, "utf8"));
  const env = loadEnv(undefined, false);
  if (!env.ok && deployment.network !== "preprod") throw new Error(env.missing.join(", "));
  const provider = env.ok ? createProvider(env.env.provider)
    : new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim() || undefined);
  const network = env.ok && env.env.provider.kind === "yaci"
    ? await resolveNetwork(env.env, provider) : deployment.network;
  if (env.ok && env.env.provider.kind !== "yaci" && env.env.network !== deployment.network) {
    throw new Error("The configured provider network does not match the native manifest.");
  }
  const identity = nativeHistoryIdentity({ network, provider }, deployment);
  const archive = new NativeFeedArchive(values.state, identity);
  if (values.status) return write(JSON.stringify(await archive.status(), null, 2) + "\n");
  if (values.export) return exportHistory(archive, await archive.status());

  const indexer = env.ok ? env.env.provider.kind : "koios";
  const chain = nativeHistoryProvider(provider, indexer, identity);
  await mkdir(values.state, { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const unlock = await lockArchive(values.state, stop);
  let retryMs = 30_000;
  try {
    while (!stop.signal.aborted) {
      let pause = retryMs;
      try {
        const result = await archive.sync(chain, stop.signal);
        retryMs = 30_000;
        if (values.once && !result.more) {
          console.log(JSON.stringify({ ...await archive.status(), safeHeight: result.safeHeight }));
          return;
        }
        if (!values.once && result.added) {
          const { checkpoint, stateCount } = await archive.status();
          console.log(JSON.stringify({ event: "native-states-archived", ...result, checkpoint, stateCount }));
        }
        pause = result.more ? 1_000 : retryMs;
      } catch (error) {
        if (values.once || stop.signal.aborted) throw error;
        const message = providerError(error);
        if (error?.status === 429 || /\b429\b/.test(message)) pause = Math.max(pause, 60_000);
        retryMs = Math.min(300_000, pause * 2);
        console.error(JSON.stringify({ event: "native-archive-retry", message, retryInMs: pause }));
      }
      await delay(pause, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (!stop.signal.aborted || error?.name !== "AbortError") throw error;
  } finally {
    await unlock();
  }
}

try { await main(); }
catch (error) {
  console.error(providerError(error));
  process.exitCode = 1;
}
