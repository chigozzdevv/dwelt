import { useCallback, useEffect, useMemo, useState } from "react";
import type { LendingDeployment, NativeFeedDeployment, PoolPriceReading } from "../src/index.js";
import type { DemoNetwork } from "./market";
import { nativeRequests, type NativePair } from "./feed-requests";

type FeedIdentity = { address: string; policyId: string; feedName: string };
export type DemoConfig = {
  network: DemoNetwork; kind: "blockfrost" | "yaci"; connected: boolean;
  feed: NativeFeedDeployment | null; deployment: LendingDeployment | null; nativeIdentity?: FeedIdentity | null;
};
export type FeedSnapshot = {
  network: DemoNetwork; deployment: NativeFeedDeployment;
  identity: { address: string; policyId: string; tokenName: string }; reading: PoolPriceReading;
};

const integers = new Set(["price", "twap", "confirmed", "depth", "asOfMs", "lastObservationMs", "lastObservationUpperMs",
  "nextObservationMs", "observations", "confirmations", "windowMs", "effectiveWindowMs", "pendingPrice", "spot",
  "time", "cumulative", "fivePercent", "tenPercent"]);

class FeedError extends Error {}
class PendingDeployment extends FeedError {}

function checkPair(pair: NativePair, feed: NativeFeedDeployment) {
  if (pair === "tusdm-ada" && (feed.network !== "preprod" || feed.feedVersion !== "native" || feed.baseSymbol !== "tUSDM" ||
      feed.baseDecimals !== 6 || (feed.quoteSymbol ?? "ADA") !== "ADA" || (feed.quoteDecimals ?? 6) !== 6 ||
      feed.source?.quote?.policyId !== "" || feed.source.quote.tokenName !== "")) {
    throw new FeedError("The response does not match the tUSDM/ADA Preprod feed.");
  }
}

export async function loadConfig(signal: AbortSignal, pair: NativePair): Promise<DemoConfig> {
  const res = await nativeRequests[pair].config.read(signal);
  if (pair && res.status === 503 && (await res.json().catch(() => null))?.code === "not_deployed") {
    throw new PendingDeployment("Waiting for the tUSDM/ADA deployment on Preprod.");
  }
  if (!res.ok) throw new FeedError("Could not load the feed configuration. Retrying…");
  const config: DemoConfig = await res.json();
  if (pair && (!config.feed || config.network !== "preprod" || config.deployment !== null ||
      (config.nativeIdentity && config.nativeIdentity.feedName !== config.feed.feedName))) {
    throw new FeedError("Could not verify the tUSDM/ADA feed configuration.");
  }
  if (config.feed) checkPair(pair, config.feed);
  return config;
}

function parseSnapshot(text: string, pair: NativePair): FeedSnapshot {
  const snapshot: FeedSnapshot = JSON.parse(text, (key, value) =>
    integers.has(key) && typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value);
  if (!snapshot.deployment?.source || !snapshot.identity || !validReading(snapshot.reading, snapshot.deployment)) {
    throw new FeedError("The feed returned an invalid price. Retrying…");
  }
  checkPair(pair, snapshot.deployment);
  return snapshot;
}

export async function loadSnapshot(signal: AbortSignal, pair: NativePair) {
  const request = nativeRequests[pair];
  const response = await request.price.read(signal);
  if (!response.ok) throw new FeedError("Could not verify the latest on-chain price. Retrying…");
  const text = await response.text();
  const snapshot = parseSnapshot(text, pair);
  signal.throwIfAborted();
  try { sessionStorage.setItem(request.snapshotKey, text); } catch { /* Storage is optional. */ }
  return snapshot;
}

export function prefetchPrice() {
  void loadSnapshot(AbortSignal.timeout(20_000), "").catch(() => {});
}

function savedSnapshot(pair: NativePair) {
  try {
    const text = sessionStorage.getItem(nativeRequests[pair].snapshotKey);
    if (!text) return;
    const snapshot = parseSnapshot(text, pair);
    const age = Date.now() - Number(snapshot.reading.asOfMs);
    if (age >= 0 && age < 600_000) return snapshot;
  } catch { return; }
}

export function useRead<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined,
  interval: number | ((value: T) => number), equal?: (a: T, b: T) => boolean) {
  const [state, setState] = useState<{ value?: T; failed?: boolean; reason?: FeedError }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    let timer: number;
    let pending = false;
    function refresh() {
      if (!document.hidden) void read();
    }
    const read = async () => {
      if (pending || controller.signal.aborted) return;
      pending = true;
      window.clearTimeout(timer);
      let delay = 5_000;
      try {
        const value = await load(AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]));
        delay = typeof interval === "number" ? interval : interval(value);
        if (!controller.signal.aborted) setState(previous => ({
          value: previous.value !== undefined && equal?.(previous.value, value) ? previous.value : value,
        }));
      } catch (error) {
        const reason = error instanceof FeedError ? error : undefined;
        if (reason instanceof PendingDeployment) delay = 30_000;
        if (!controller.signal.aborted) setState(previous => ({ ...previous, failed: true, reason }));
      }
      pending = false;
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay);
    };
    void read();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, interval, equal, attempt]);
  return { ...state, retry: () => setAttempt(n => n + 1) };
}

const sameConfig = (a: DemoConfig, b: DemoConfig) => JSON.stringify(a) === JSON.stringify(b);
const sameAsset = (a: { policyId: string; tokenName: string } | undefined, b: { policyId: string; tokenName: string }) =>
  a?.policyId === b.policyId && a?.tokenName === b.tokenName;
const labels = { live: "Live", paused: "Paused", warming: "Warming up", thin: "Low liquidity", stale: "Stale",
  offline: "Update delayed", unavailable: "Unavailable", loading: "Loading", checking: "Checking", future: "Clock mismatch" } as const;

function validReading(reading: PoolPriceReading, feed: NativeFeedDeployment) {
  if (!reading || !["live", "paused", "warming", "thin", "stale"].includes(reading.status) ||
      typeof reading.lastObservationMs !== "bigint" || typeof reading.asOfMs !== "bigint" ||
      typeof reading.price !== "bigint" || reading.price <= 0n || typeof reading.observations !== "bigint" ||
      typeof reading.depth !== "bigint" || typeof reading.feedOutRef !== "string" || !/^[a-f\d]{64}#\d+$/.test(reading.feedOutRef) ||
      [reading.spot, reading.pendingPrice, reading.effectiveWindowMs].some(value => value != null && typeof value !== "bigint") ||
      (reading.twap !== null && (typeof reading.twap !== "bigint" || reading.twap <= 0n)) ||
      (reading.costToMove && (typeof reading.costToMove.fivePercent !== "bigint" || typeof reading.costToMove.tenPercent !== "bigint"))) {
    return false;
  }
  if (reading.status !== "live") return true;
  const proof = reading.nativeReading;
  const age = reading.asOfMs - reading.lastObservationMs;
  return !!proof && !!reading.twap && proof.twap === reading.twap && proof.confirmed === reading.price &&
    proof.depth === reading.depth && proof.depth > 0n && proof.confirmations === reading.observations &&
    proof.confirmations >= BigInt(feed.warmup) && proof.asOfMs === reading.lastObservationMs &&
    age >= 0n && age <= BigInt(feed.maxStalenessMs) && typeof proof.effectiveWindowMs === "bigint" &&
    proof.effectiveWindowMs >= BigInt(feed.windowMs) && proof.effectiveWindowMs <= BigInt(feed.windowMs) * 2n &&
    sameAsset(proof.base, feed.source.base) && sameAsset(proof.quote, feed.source.quote);
}

export function collateralReading(config: DemoConfig | undefined, snapshot: FeedSnapshot | undefined, failed: boolean, now: number,
  saved?: FeedSnapshot) {
  const feed = config?.deployment?.feed ?? config?.feed;
  const pin = config?.nativeIdentity;
  let reading: PoolPriceReading | undefined;
  let status: keyof typeof labels = failed || (config && (!feed || !pin)) ? "unavailable" : "loading";
  let error = config && !feed ? "No native feed is configured for this network."
    : feed && !pin ? "Could not verify the configured feed identity." : undefined;
  const source = snapshot ?? saved;
  if (source && config && feed && pin) {
    const { identity, deployment, reading: candidate } = source;
    const pair = deployment?.source;
    const matches = source.network === config.network && deployment?.network === config.network &&
      identity?.address === pin.address && identity.policyId === pin.policyId && identity.tokenName === pin.feedName &&
      deployment.feedName === feed.feedName && feed.feedName === pin.feedName && deployment.feedVersion === "native" &&
      deployment.baseSymbol === feed.baseSymbol && (deployment.quoteSymbol ?? "ADA") === (feed.quoteSymbol ?? "ADA") &&
      deployment.baseDecimals === feed.baseDecimals && deployment.quoteDecimals === feed.quoteDecimals &&
      deployment.windowMs === feed.windowMs && deployment.maxStalenessMs === feed.maxStalenessMs && deployment.warmup === feed.warmup &&
      sameAsset(pair?.base, feed.source.base) && sameAsset(pair?.quote, feed.source.quote);
    if (!matches && snapshot) {
      status = "unavailable";
      error = "The oracle response belongs to a different feed.";
    } else if (matches && !validReading(candidate, feed)) {
      status = "unavailable";
      error = "The oracle returned an invalid native price reading.";
    } else if (matches) {
      reading = candidate;
      const age = BigInt(now) - reading.lastObservationMs;
      status = age < 0n ? "future" : age > BigInt(feed.maxStalenessMs) ? "stale"
        : failed ? "offline" : snapshot ? reading.status : "checking";
    }
  }
  if (failed && !error) error = reading ? "Showing the last reading. Retrying…" : "Could not refresh the feed. Retrying…";
  const price = status === "live" ? reading?.twap ?? null : null;
  return { reading, price, status, statusLabel: labels[status], feedError: error };
}

export function useFeedConfig(pair: NativePair = "") {
  return useRead(useCallback((signal: AbortSignal) => loadConfig(signal, pair), [pair]), 30_000, sameConfig);
}

export function useClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, []);
  return now;
}

export function useNativeFeed(pair: NativePair = "") {
  const config = useFeedConfig(pair);
  const pendingDeployment = config.reason instanceof PendingDeployment;
  const load = useCallback((signal: AbortSignal) => loadSnapshot(signal, pair), [pair]);
  const snapshot = useRead(pair && (!config.value || pendingDeployment) ? undefined : load, 15_000);
  const saved = useMemo(() => savedSnapshot(pair), [pair]);
  const now = useClock();
  const result = collateralReading(config.value, snapshot.value, Boolean(snapshot.failed || config.failed), now, saved);
  const configError = config.failed ? config.reason?.message ?? "Could not refresh the feed configuration. Retrying…" : undefined;
  const feedError = result.reading || !config.value?.nativeIdentity ? result.feedError : snapshot.reason?.message ?? result.feedError;
  return { ...result, config: config.value, pendingDeployment, configError, feedError, now };
}
