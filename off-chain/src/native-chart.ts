import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NativeFeedArchive, NativeHistoryCheckpointChanged, type nativeHistoryIdentity, type NativeHistoryProvider } from "./native-history.js";

const MAX_POINTS = 1_440;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 300_000;
type Identity = ReturnType<typeof nativeHistoryIdentity>;
type Archive = Pick<NativeFeedArchive, "sync" | "status" | "tail">;
type Published = Awaited<ReturnType<NativeFeedArchive["status"]>>["latest"];
type ReadHistory = (sync: (source: NativeHistoryProvider) => ReturnType<Archive["sync"]>) => ReturnType<Archive["sync"]>;
class ChartArchiveBusy extends Error {}
class ChartArchiveOrphaned extends Error {}

export type NativeChartPoint = {
  confirmedAtMs: string;
  observedAtMs: string;
  price: string;
  samplePrice: string;
  depth?: string;
  reservesChanged?: boolean;
  twapAtConfirmation: string | null;
  effectiveWindowMs: string | null;
  output: string;
  continuityReset: boolean;
  freshnessGapBefore: { fromMs: string; toMs: string } | null;
};

export type NativeChartSnapshot = {
  kind: "dwelt-native-history";
  network: string;
  policyId: string;
  feedName: string;
  scale: string;
  maxStalenessMs: string;
  status: "loading" | "empty" | "live" | "stale" | "unavailable";
  fetchedAtMs: string | null;
  retryAtMs?: string;
  points: readonly NativeChartPoint[];
};

function chartPoint(state: NonNullable<Published>): NativeChartPoint {
  const {
    observedAtMs, price, samplePrice, twapAtConfirmation, effectiveWindowMs, output, continuityReset, freshnessGapBefore,
  } = state;
  return {
    confirmedAtMs: String(state.confirmedAtMs), observedAtMs, price, samplePrice, depth: state.depth,
    twapAtConfirmation, effectiveWindowMs, output, continuityReset, freshnessGapBefore,
  };
}

const temporaryArchive = async (identity: Identity) => new NativeFeedArchive(
  await mkdtemp(join(tmpdir(), `dwelt-native-chart-${identity.network}-${identity.unit.slice(0, 20)}-`)), identity,
);

async function isOrphaned(path: string) {
  const processId = Number(await readFile(path, "utf8").catch(() => ""));
  if (!Number.isSafeInteger(processId) || processId <= 0) return false;
  try { process.kill(processId, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}

async function openChartArchive(identity: Identity): Promise<Archive> {
  if (identity.network === "devnet") return temporaryArchive(identity);
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const directory = join(tmpdir(), `dwelt-native-chart-v1-${key}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "writer.lock");
  const archive = new NativeFeedArchive(directory, identity);
  return {
    status: () => archive.status(),
    tail: (count, cursor) => archive.tail(count, cursor),
    async sync(provider, signal) {
      const lock = await open(lockPath, "wx", 0o600).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
        throw error;
      });
      if (!lock) {
        if (await isOrphaned(lockPath)) throw new ChartArchiveOrphaned();
        throw new ChartArchiveBusy();
      }
      const cleanup = () => { try { unlinkSync(lockPath); } catch { /* Temporary cache lock. */ } };
      process.once("exit", cleanup);
      try {
        await lock.writeFile(String(process.pid));
        return await archive.sync(provider, signal);
      } finally {
        process.removeListener("exit", cleanup);
        await lock.close().finally(() => unlink(lockPath));
      }
    },
  };
}

export function nativeChartCache(
  identity: Identity,
  provider: NativeHistoryProvider | ReadHistory | null,
  openArchive: () => Promise<Archive> = () => openChartArchive(identity),
  now = Date.now,
) {
  const readHistory: ReadHistory | null = !provider ? null :
    typeof provider === "function" ? provider : sync => sync(provider);
  let snapshot: NativeChartSnapshot = {
    kind: "dwelt-native-history", network: identity.network, policyId: identity.policyId, feedName: identity.tokenName,
    scale: identity.scale, maxStalenessMs: String(identity.maxStalenessMs), status: "loading", fetchedAtMs: null, points: [],
  };
  let opening: Promise<Archive> | undefined;
  let pending: Promise<void> | undefined;
  let nextRefresh = 0;
  let retry = RETRY_MS;
  let loadedCount = 0;
  let rebuild = false;
  const shutdown = new AbortController();

  async function readPoints(source: Archive) {
    const cursor = await source.status();
    const previous = snapshot.points.at(-1);
    const added = cursor.stateCount - loadedCount;
    const latestChanged = cursor.latest?.output !== previous?.output;
    if (added < 0 || (added > 0) !== latestChanged) throw new Error("The native chart archive cursor is inconsistent.");
    if (!latestChanged) return snapshot.points;
    const append = previous !== undefined && added <= MAX_POINTS;
    const states = await source.tail(append ? added : MAX_POINTS, cursor);
    if (append && states[0]?.previousOutput !== previous.output) {
      throw new Error("The latest native chart states do not follow the saved point.");
    }
    const additions = states.map((state, i) => {
      const point = chartPoint(state);
      const prior = i > 0 ? states[i - 1] : append ? previous : undefined;
      if (!identity.composite && prior && prior.depth !== undefined) {
        point.reservesChanged = prior.depth !== point.depth || prior.samplePrice !== point.samplePrice;
      }
      return point;
    });
    loadedCount = cursor.stateCount;
    return append ? [...snapshot.points, ...additions].slice(-MAX_POINTS) : additions;
  }

  async function restoreArchive() {
    const archive = await (rebuild ? temporaryArchive(identity) : openArchive());
    try {
      snapshot = { ...snapshot, points: await readPoints(archive) };
      return archive;
    } catch (error) {
      if (!readHistory) throw error;
      // Keep an inconsistent disk cache intact and re-verify from registration.
      return temporaryArchive(identity);
    }
  }

  function openSavedArchive() {
    return opening ??= restoreArchive().catch(error => {
      opening = undefined;
      throw error;
    });
  }

  async function refresh() {
    try {
      const archive = await openSavedArchive();
      let more: boolean;
      do {
        shutdown.signal.throwIfAborted();
        more = readHistory ? (await readHistory(source => archive.sync(source, shutdown.signal))).more : false;
        const points = await readPoints(archive);
        const last = points.at(-1);
        const delayed = !readHistory && last && now() - Number(last.confirmedAtMs) > 2 * identity.maxStalenessMs;
        snapshot = { ...snapshot, points, fetchedAtMs: String(now()), retryAtMs: undefined,
          status: more ? "loading" : !last ? "empty" : delayed ? "stale" : "live" };
      } while (more);
      retry = RETRY_MS;
      nextRefresh = now() + (identity.network === "devnet" ? 5_000 : RETRY_MS);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      if (error instanceof NativeHistoryCheckpointChanged || error instanceof ChartArchiveOrphaned) {
        rebuild = true;
        opening = undefined;
        loadedCount = 0;
        snapshot = { ...snapshot, status: "loading", points: [], fetchedAtMs: null, retryAtMs: undefined };
        retry = RETRY_MS;
        nextRefresh = now() + 3_000;
        return;
      }
      const rateLimited = typeof error === "object" && error !== null && "status" in error && error.status === 429;
      const busy = error instanceof ChartArchiveBusy;
      const pause = busy ? 5_000 : rateLimited ? Math.max(retry, 60_000) : retry;
      nextRefresh = now() + pause;
      snapshot = { ...snapshot, status: busy ? "loading" : snapshot.points.length > 0 ? "stale" : "unavailable",
        retryAtMs: String(nextRefresh) };
      if (!busy) retry = Math.min(MAX_RETRY_MS, pause * 2);
    }
  }

  return {
    async restore() { await openSavedArchive(); },
    read(): NativeChartSnapshot {
      if (!pending && !shutdown.signal.aborted && now() >= nextRefresh) {
        pending = refresh().finally(() => { pending = undefined; });
      }
      return snapshot;
    },
    close: () => shutdown.abort(),
  };
}
