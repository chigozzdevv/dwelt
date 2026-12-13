import { useCallback, useEffect, useMemo, useState } from "react";
import { checkExpiry, type Price } from "dwelt-sdk";
import { useSdkPrice } from "./sdk-price";
import { PREPROD_MINSWAP_V2 } from "../src/feed-catalog.js";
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
  "time", "cumulative", "changedAfter", "tokens", "lovelace", "fivePercent", "tenPercent"]);

class FeedError extends Error {}
class PendingDeployment extends FeedError {}

function checkPair(pair: NativePair, feed: NativeFeedDeployment) {
  if (!pair && feed.network !== "preprod") return;
  const { symbol } = nativeRequests[pair];
  if (feed.network !== "preprod" || feed.feedVersion !== "native" || feed.baseSymbol !== symbol ||
      !!feed.aggregation !== pair.endsWith("-v2") || feed.baseDecimals !== (symbol === "tMIN" ? 0 : 6) || (feed.quoteSymbol ?? "ADA") !== "ADA" || (feed.quoteDecimals ?? 6) !== 6 ||
      feed.source?.quote?.policyId !== "" || feed.source.quote.tokenName !== "") {
    throw new FeedError(`The response does not match the ${symbol}/ADA Preprod feed.`);
  }
}

export async function loadConfig(signal: AbortSignal, pair: NativePair): Promise<DemoConfig> {
  const res = await nativeRequests[pair].config.read(signal);
  if (pair === "tusdm-ada" && res.status === 503 && (await res.json().catch(() => null))?.code === "not_deployed") {
    throw new PendingDeployment("tUSDM/ADA is coming soon.");
  }
  if (!res.ok) throw new FeedError("Could not load the feed. Retrying…");
  const config: DemoConfig = await res.json();
  const { feed, deployment, nativeIdentity, network } = config;
  if ((pair && (!feed || network !== "preprod")) || (feed && feed.network !== network) ||
      (nativeIdentity && nativeIdentity.feedName !== feed?.feedName) ||
      (deployment && (deployment.kind !== "lending" || deployment.network !== network || !feed || !sameFeed(deployment.feed, feed)))) {
    throw new FeedError(`Could not verify the ${nativeRequests[pair].symbol}/ADA feed.`);
  }
  if (feed) checkPair(pair, feed);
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

export async function loadSnapshot(signal: AbortSignal, pair: NativePair, source: "price" | "collateral" = "price") {
  const request = nativeRequests[pair];
  const response = await request[source].read(signal);
  if (!response.ok) throw new FeedError("Could not verify the latest on-chain price. Retrying…");
  const text = await response.text();
  const snapshot = parseSnapshot(text, pair);
  signal.throwIfAborted();
  try { sessionStorage.setItem(request.snapshotKey, text); } catch {}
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

export function pollWhileVisible(read: () => Promise<number>, signal: AbortSignal) {
  let timer: number;
  let pending = false;
  async function refresh() {
    if (signal.aborted || document.hidden || pending) return;
    pending = true;
    window.clearTimeout(timer);
    try {
      const delay = await read();
      if (!signal.aborted) timer = window.setTimeout(refresh, delay);
    } finally {
      pending = false;
    }
  }
  document.addEventListener("visibilitychange", refresh, { signal });
  window.addEventListener("online", refresh, { signal });
  window.addEventListener("pageshow", refresh, { signal });
  signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  void refresh();
}

export function useRead<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined,
  interval: number | ((value: T) => number), equal?: (a: T, b: T) => boolean) {
  const [state, setState] = useState<{ value?: T; failed?: boolean; reason?: FeedError }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    pollWhileVisible(async () => {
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
      return delay;
    }, controller.signal);
    return () => controller.abort();
  }, [load, interval, equal, attempt]);
  return { ...state, retry: () => setAttempt(n => n + 1) };
}

const sameConfig = (a: DemoConfig, b: DemoConfig) => JSON.stringify(a) === JSON.stringify(b);
const sameAsset = (a: { policyId: string; tokenName: string } | undefined, b: { policyId: string; tokenName: string }) =>
  a?.policyId === b.policyId && a?.tokenName === b.tokenName;

function sameFeed(a: NativeFeedDeployment, b: NativeFeedDeployment) {
  return a?.network === b.network && a.feedName === b.feedName && a.feedVersion === "native" && b.feedVersion === "native" &&
    a.baseSymbol === b.baseSymbol && (a.quoteSymbol ?? "ADA") === (b.quoteSymbol ?? "ADA") &&
    a.baseDecimals === b.baseDecimals && (a.quoteDecimals ?? 6) === (b.quoteDecimals ?? 6) &&
    a.windowMs === b.windowMs && a.maxStalenessMs === b.maxStalenessMs && a.warmup === b.warmup &&
    a.registrationSeed?.txHash === b.registrationSeed?.txHash && a.registrationSeed?.outputIndex === b.registrationSeed?.outputIndex &&
    a.settings?.seedUtxo?.txHash === b.settings.seedUtxo.txHash && a.settings.seedUtxo.outputIndex === b.settings.seedUtxo.outputIndex &&
    a.settings.authKeyHash === b.settings.authKeyHash && a.settings.applyDelay === b.settings.applyDelay &&
    JSON.stringify(a.aggregation) === JSON.stringify(b.aggregation) &&
    a.poolAddress === b.poolAddress && a.source?.poolScriptHash === b.source.poolScriptHash &&
    a.source.authPolicy === b.source.authPolicy && a.source.authName === b.source.authName && a.source.lpName === b.source.lpName &&
    sameAsset(a.source.base, b.source.base) && sameAsset(a.source.quote, b.source.quote);
}

const labels = { live: "Live", paused: "Paused", warming: "Warming up", thin: "Low liquidity", suspended: "Suspended", stale: "Stale",
  offline: "Update delayed", unavailable: "Unavailable", loading: "Loading", checking: "Checking", future: "Clock mismatch" } as const;

export function poolLiquidity(feed: NativeFeedDeployment, reading: PoolPriceReading) {
  if (!feed.aggregation) {
    const { poolScriptHash, authPolicy, authName } = PREPROD_MINSWAP_V2;
    const { source } = feed;
    const known = feed.network === "preprod" && source.poolScriptHash === poolScriptHash &&
      source.authPolicy === authPolicy && source.authName === authName && source.lpName;
    const protocol = known ? "minswap-v2" as const : null;
    return [{ protocol, lovelace: reading.depth, minimum: reading.minDepth }];
  }
  const rules = [feed.aggregation.primary, ...feed.aggregation.additional];
  return reading.sources?.map(({ protocol, lovelace }, i) => ({
    protocol, lovelace, minimum: Math.max(rules[i].minDepth, reading.minDepth ?? 0),
  })) ?? [];
}

function validReading(reading: PoolPriceReading, feed: NativeFeedDeployment) {
  if (!reading || !["live", "paused", "warming", "thin", "stale", "suspended"].includes(reading.status) ||
      typeof reading.lastObservationMs !== "bigint" || typeof reading.asOfMs !== "bigint" ||
      typeof reading.price !== "bigint" || typeof reading.observations !== "bigint" ||
      (reading.price <= 0n && !(feed.aggregation && reading.price === 0n && reading.depth === 0n &&
        reading.pendingPrice === 0n && reading.twap === null && reading.observations === 0n &&
        ["suspended", "stale", "paused"].includes(reading.status))) ||
      typeof reading.depth !== "bigint" || typeof reading.feedOutRef !== "string" || !/^[a-f\d]{64}#\d+$/.test(reading.feedOutRef) ||
      (reading.minDepth !== undefined && (!Number.isSafeInteger(reading.minDepth) || reading.minDepth <= 0)) ||
      [reading.spot, reading.pendingPrice, reading.effectiveWindowMs].some(value => value != null && typeof value !== "bigint") ||
      (reading.twap !== null && (typeof reading.twap !== "bigint" || reading.twap <= 0n)) ||
      (reading.costToMove && (typeof reading.costToMove.fivePercent !== "bigint" || typeof reading.costToMove.tenPercent !== "bigint"))) {
    return false;
  }
  if (feed.aggregation) {
    const { primary, additional, quorum } = feed.aggregation;
    const pools = [primary, ...additional];
    if (!Array.isArray(reading.sources) || reading.sources.length !== pools.length ||
        !reading.sources.every((s, i) => s?.protocol === pools[i].protocol &&
          ["included", "eligible", "thin", "inactive", "unpriced", "disagreement", "outlier"].includes(s.status) &&
          typeof s.price === "bigint" && s.price >= 0n && typeof s.lovelace === "bigint" && s.lovelace > 0n &&
          typeof s.changedAfter === "bigint" && s.changedAfter >= 0n && s.changedAfter < reading.lastObservationMs)) return false;
    const group = reading.sources.filter(s => s.status === "included");
    if ((reading.status === "suspended" && reading.depth !== 0n) || (reading.depth > 0n && group.length < quorum) ||
        group.reduce((total, s) => total + s.lovelace, 0n) !== reading.depth) return false;
  } else if (reading.sources !== undefined || reading.status === "suspended") return false;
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
  let error = config && !feed ? "No feed on this network."
    : feed && !pin ? "Could not verify the feed identity." : undefined;
  const source = snapshot ?? saved;
  if (source && config && feed && pin) {
    const { identity, deployment, reading: candidate } = source;
    const matches = source.network === config.network && deployment?.network === config.network &&
      identity?.address === pin.address && identity.policyId === pin.policyId && identity.tokenName === pin.feedName &&
      feed.feedName === pin.feedName && sameFeed(deployment, feed);
    if (!matches && snapshot) {
      status = "unavailable";
      error = "The oracle response belongs to a different feed.";
    } else if (matches && !validReading(candidate, feed)) {
      status = "unavailable";
      error = "Price verification failed.";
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

export function priceRefreshDelay({ network, reading, deployment }: FeedSnapshot, now = Date.now()) {
  if (network !== "preprod" || reading.status === "paused" || typeof reading.nextObservationMs !== "bigint") return 15_000;
  const expires = Number(reading.lastObservationMs) + deployment.maxStalenessMs;
  if (now > expires + 60_000) return 15_000;
  const nextCheck = Math.min(Number(reading.nextObservationMs), expires);
  return Math.max(5_000, Math.min(20_000, nextCheck - now));
}

export function sdkQuote(value: Price, now: number) {
  const current = checkExpiry(value, now);
  const status = current.observedAtMs > now ? "future" : current.status;
  const price = status === "live" && current.twap !== null ? BigInt(current.twap) : null;
  return { price, status, statusLabel: labels[status], observedAt: BigInt(current.observedAtMs) };
}

export function useNativeFeed(pair: NativePair = "", source: "price" | "collateral" = "price") {
  const config = useFeedConfig(pair);
  const pendingDeployment = config.reason instanceof PendingDeployment;
  const load = useCallback((signal: AbortSignal) => loadSnapshot(signal, pair, source), [pair, source]);
  const snapshot = useRead(pair && (!config.value || pendingDeployment) ? undefined : load, priceRefreshDelay);
  const saved = useMemo(() => savedSnapshot(pair), [pair]);
  const now = useClock();
  const result = collateralReading(config.value, snapshot.value, Boolean(snapshot.failed || config.failed), now, saved);
  const configError = config.failed ? config.reason?.message ?? "Could not refresh the feed. Retrying…" : undefined;
  const feedError = result.reading || !config.value?.nativeIdentity ? result.feedError : snapshot.reason?.message ?? result.feedError;
  const base = { ...result, config: config.value, pendingDeployment, configError, feedError, now };
  const publicCollateral = source === "collateral" && config.value?.network === "preprod";
  const sdk = useSdkPrice(publicCollateral ? config.value : undefined);
  if (!publicCollateral) return base;
  if (!sdk.feed || config.failed || sdk.snapshot?.failed || !sdk.snapshot?.value) {
    const status = !sdk.feed ? "unavailable" : config.failed || sdk.snapshot?.failed ? "offline" : "loading";
    return { ...base, status, statusLabel: labels[status], price: null, reading: undefined,
      feedError: !sdk.feed ? "Could not verify the feed identity." : sdk.snapshot?.failed ? "Reconnecting to the feed…" : undefined };
  }
  const value = sdk.snapshot.value;
  const quote = sdkQuote(value, now);
  const reading = snapshot.value && result.reading;
  if (reading?.feedOutRef === value.output && reading.status !== "live" && quote.status === "live") {
    return { ...base, price: null };
  }
  return { ...base, ...quote, reading, feedError: undefined };
}
