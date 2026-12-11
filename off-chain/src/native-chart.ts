import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NativeFeedArchive, type nativeHistoryIdentity, type NativeHistoryProvider } from "./native-history.js";

const MAX_POINTS = 1_440;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 300_000;
type Identity = ReturnType<typeof nativeHistoryIdentity>;
type Archive = Pick<NativeFeedArchive, "sync" | "status" | "tail">;
type Published = Awaited<ReturnType<NativeFeedArchive["status"]>>["latest"];

export type NativeChartPoint = {
  confirmedAtMs: string;
  observedAtMs: string;
  price: string;
  samplePrice: string;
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
  status: "loading" | "live" | "stale" | "unavailable";
  fetchedAtMs: string | null;
  points: readonly NativeChartPoint[];
};

function chartPoint(state: NonNullable<Published>): NativeChartPoint {
  const {
    observedAtMs, price, samplePrice, twapAtConfirmation, effectiveWindowMs, output, continuityReset, freshnessGapBefore,
  } = state;
  return {
    confirmedAtMs: String(state.confirmedAtMs), observedAtMs, price, samplePrice,
    twapAtConfirmation, effectiveWindowMs, output, continuityReset, freshnessGapBefore,
  };
}

export function nativeChartCache(
  identity: Identity,
  provider: NativeHistoryProvider,
  openArchive: () => Promise<Archive> = async () => new NativeFeedArchive(
    await mkdtemp(join(tmpdir(), `dwelt-native-chart-${identity.network}-${identity.unit.slice(0, 20)}-`)), identity,
  ),
  now = Date.now,
) {
  let snapshot: NativeChartSnapshot = {
    kind: "dwelt-native-history", network: identity.network, policyId: identity.policyId, feedName: identity.tokenName,
    scale: identity.scale, maxStalenessMs: String(identity.maxStalenessMs), status: "loading", fetchedAtMs: null, points: [],
  };
  let archive: Archive | undefined;
  let pending: Promise<void> | undefined;
  let nextRefresh = 0;
  let retry = RETRY_MS;
  let loadedCount = 0;
  const shutdown = new AbortController();

  async function refresh() {
    try {
      archive ??= await openArchive();
      let more: boolean;
      do {
        shutdown.signal.throwIfAborted();
        ({ more } = await archive.sync(provider, shutdown.signal));
        const cursor = await archive.status();
        const previous = snapshot.points.at(-1);
        const added = cursor.stateCount - loadedCount;
        const latestChanged = cursor.latest?.output !== previous?.output;
        if (added < 0 || (added > 0) !== latestChanged) throw new Error("The native chart archive cursor is inconsistent.");
        let points = snapshot.points;
        if (latestChanged) {
          const append = previous !== undefined && added <= MAX_POINTS;
          const states = await archive.tail(append ? added : MAX_POINTS, cursor);
          if (append && states[0]?.previousOutput !== previous.output) {
            throw new Error("The latest native chart states do not follow the saved point.");
          }
          const additions = states.map(chartPoint);
          points = append ? [...points, ...additions].slice(-MAX_POINTS) : additions;
        }
        snapshot = {
          ...snapshot, points, fetchedAtMs: String(now()), status: more || points.length === 0 ? "loading" : "live",
        };
        loadedCount = cursor.stateCount;
      } while (more);
      retry = RETRY_MS;
      nextRefresh = now() + (identity.network === "devnet" ? 5_000 : RETRY_MS);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      snapshot = { ...snapshot, status: snapshot.points.length > 0 ? "stale" : "unavailable" };
      const rateLimited = typeof error === "object" && error !== null && "status" in error && error.status === 429;
      const pause = rateLimited ? Math.max(retry, 60_000) : retry;
      nextRefresh = now() + pause;
      retry = Math.min(MAX_RETRY_MS, pause * 2);
    }
  }

  return {
    read(): NativeChartSnapshot {
      if (!pending && !shutdown.signal.aborted && now() >= nextRefresh) {
        pending = refresh().finally(() => { pending = undefined; });
      }
      return snapshot;
    },
    close: () => shutdown.abort(),
  };
}
