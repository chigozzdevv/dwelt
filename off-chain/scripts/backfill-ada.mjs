import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AdaArchive } from "../dist/backfill.js";
import { KoiosPreprodProvider } from "../dist/koios-provider.js";
import { demeterPreprodProvider, providerError } from "../dist/node.js";
import { preprodAdaFeed, preprodAdaFirstTransaction } from "./preprod-feed.mjs";

async function exclusiveLock(state, controller) {
  const path = join(state, "writer.lock");
  await (await open(path, "a", 0o600)).close();
  const command = process.platform === "darwin" ? "lockf" : "flock";
  const args = process.platform === "darwin" ? ["-kns", "-t", "0", path] : ["-n", path];
  const lock = spawn(command, [...args, "sh", "-c", "printf 'locked\n'; cat >/dev/null"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    lock.once("error", reject);
    lock.once("exit", () => reject(new Error("The ADA/USD archive is locked by another writer.")));
    lock.stdout.once("data", resolve);
  });
  let releasing = false;
  const exited = new Promise(resolve => lock.once("exit", () => {
    if (!releasing) controller.abort(new Error("The ADA/USD archive writer lost its lock."));
    resolve();
  }));
  return async () => {
    releasing = true;
    if (lock.exitCode === null && lock.signalCode === null) lock.stdin.end();
    await exited;
  };
}

function write(value) {
  return new Promise((resolve, reject) => process.stdout.write(value, error => error ? reject(error) : resolve()));
}

async function exportHistory(archive, cursor) {
  const info = JSON.stringify(cursor);
  await write(info.slice(0, -1) + ',"history":[');
  let previous;
  for await (const report of archive.reports(cursor)) {
    const gap = previous ? BigInt(report.confirmedAtMs) - BigInt(previous.expiresAtMs) : 0n;
    const entry = gap > 0n ? {
      ...report, gapBefore: { from: previous.expiresAt, to: report.confirmedAt, durationMs: gap.toString() },
    } : report;
    await write((previous ? ",\n" : "") + JSON.stringify(entry));
    previous = report;
  }
  await write("]}\n");
}

async function main() {
  const { values } = parseArgs({ options: {
    state: { type: "string" }, once: { type: "boolean" }, status: { type: "boolean" }, export: { type: "boolean" },
  } });
  if (!values.state || [values.once, values.status, values.export].filter(Boolean).length > 1) {
    throw new Error("Use backfill-ada.mjs --state <directory> [--once | --status | --export].");
  }
  const demeter = !values.status && !values.export ? demeterPreprodProvider() : undefined;
  const archive = new AdaArchive(values.state, preprodAdaFeed, preprodAdaFirstTransaction, demeter ? "blockfrost" : "koios");
  if (values.status) return write(JSON.stringify(await archive.status(), null, 2) + "\n");
  if (values.export) return exportHistory(archive, await archive.status());

  await mkdir(values.state, { mode: 0o700, recursive: true });
  const cancellation = new AbortController();
  const stop = () => cancellation.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const unlock = await exclusiveLock(values.state, cancellation);
  let backoff = 30_000;
  try {
    const provider = demeter ?? new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim() || undefined);
    while (!cancellation.signal.aborted) {
      let wait;
      try {
        const result = await archive.sync(provider, cancellation.signal);
        backoff = 30_000;
        if (values.once && !result.more) return write(JSON.stringify(await archive.status(), null, 2) + "\n");
        if (!values.once && result.added) {
          const { reportCount, checkpoint } = await archive.status();
          console.log(JSON.stringify({ event: "reports-archived", added: result.added, reportCount, checkpoint }));
        }
        wait = result.more ? 1_000 : 30_000;
      } catch (error) {
        if (cancellation.signal.aborted || values.once) throw error;
        const message = providerError(error);
        const rateLimited = error?.status === 429 || /\b429\b/.test(message);
        wait = Math.max(backoff, rateLimited ? 60_000 : 0);
        backoff = Math.min(wait * 2, 300_000);
        console.error(JSON.stringify({ event: "archive-retry", message, retryInMs: wait }));
      }
      await delay(wait, undefined, { signal: cancellation.signal });
    }
  } catch (error) {
    if (!(cancellation.signal.aborted && error?.name === "AbortError")) throw error;
  } finally {
    await unlock();
  }
}

try {
  await main();
} catch (error) {
  console.error(providerError(error));
  process.exitCode = 1;
}
