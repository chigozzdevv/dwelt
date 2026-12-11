import { useEffect, useState } from "react";
import type { LendingDeployment, NativeFeedDeployment, PoolPriceReading } from "../src/index.js";
import type { DemoNetwork } from "./market";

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

async function loadConfig(signal: AbortSignal): Promise<DemoConfig> {
  const res = await fetch("/api/demo/lending-config", { signal, cache: "no-store" });
  if (!res.ok) throw new Error("Could not load the market configuration.");
  return res.json();
}

async function loadSnapshot(signal: AbortSignal): Promise<FeedSnapshot> {
  const res = await fetch("/api/feeds", { signal, cache: "no-store" });
  if (!res.ok) throw new Error("Could not refresh the collateral oracle.");
  const snapshot: FeedSnapshot = JSON.parse(await res.text(), (key, value) =>
    integers.has(key) && typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value);
  if (!validReading(snapshot.reading, snapshot.deployment)) throw new Error("The oracle returned an invalid native price reading.");
  return snapshot;
}

function useRead<T>(load: (signal: AbortSignal) => Promise<T>, interval: number, equal?: (a: T, b: T) => boolean) {
  const [state, setState] = useState<{ value?: T; failed?: boolean }>({});
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function read() {
      let delay = interval;
      try {
        const value = await load(AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]));
        if (!controller.signal.aborted) setState(previous => ({
          value: previous.value !== undefined && equal?.(previous.value, value) ? previous.value : value,
        }));
      } catch {
        delay = 5_000;
        if (!controller.signal.aborted) setState(previous => ({ ...previous, failed: true }));
      }
      if (!controller.signal.aborted) timer = window.setTimeout(read, delay);
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [load, interval, equal]);
  return state;
}

const sameConfig = (a: DemoConfig, b: DemoConfig) => JSON.stringify(a) === JSON.stringify(b);
const sameAsset = (a: { policyId: string; tokenName: string } | undefined, b: { policyId: string; tokenName: string }) =>
  a?.policyId === b.policyId && a?.tokenName === b.tokenName;
const labels = { live: "Live", paused: "Paused", warming: "Warming up", thin: "Low liquidity", stale: "Stale",
  offline: "Update unavailable", unavailable: "Unavailable", loading: "Loading", future: "Clock mismatch" } as const;

function validReading(reading: PoolPriceReading, feed: NativeFeedDeployment) {
  if (!reading || !["live", "paused", "warming", "thin", "stale"].includes(reading.status) ||
      typeof reading.lastObservationMs !== "bigint" || typeof reading.asOfMs !== "bigint" ||
      typeof reading.price !== "bigint" || reading.price <= 0n || typeof reading.observations !== "bigint" ||
      typeof reading.depth !== "bigint" || !/^[a-f\d]{64}#\d+$/.test(reading.feedOutRef) ||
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

export function collateralReading(config: DemoConfig | undefined, snapshot: FeedSnapshot | undefined, failed: boolean, now: number) {
  const feed = config?.deployment?.feed ?? config?.feed;
  const pin = config?.nativeIdentity;
  let reading: PoolPriceReading | undefined;
  let status: keyof typeof labels = failed || (config && (!feed || !pin)) ? "unavailable" : "loading";
  let error = feed && !pin ? "The configured feed identity is unavailable." : undefined;
  if (snapshot && config && feed && pin) {
    const { identity, deployment, reading: candidate } = snapshot;
    const pair = deployment?.source;
    const matches = snapshot.network === config.network && deployment?.network === config.network &&
      identity?.address === pin.address && identity.policyId === pin.policyId && identity.tokenName === pin.feedName &&
      deployment.feedName === feed.feedName && feed.feedName === pin.feedName && deployment.feedVersion === "native" &&
      deployment.baseDecimals === feed.baseDecimals && deployment.quoteDecimals === feed.quoteDecimals &&
      deployment.windowMs === feed.windowMs && deployment.maxStalenessMs === feed.maxStalenessMs && deployment.warmup === feed.warmup &&
      sameAsset(pair?.base, feed.source.base) && sameAsset(pair?.quote, feed.source.quote);
    if (!matches) {
      status = "unavailable";
      error = "The oracle response belongs to a different feed.";
    } else if (!validReading(candidate, feed)) {
      status = "unavailable";
      error = "The oracle returned an invalid native price reading.";
    } else {
      reading = candidate;
      const age = BigInt(now) - reading.lastObservationMs;
      status = age < 0n ? "future" : age > BigInt(feed.maxStalenessMs) ? "stale" : failed ? "offline" : reading.status;
    }
  }
  if (failed && !error) error = reading ? "The oracle refresh failed. Showing the last verified observation." : "Could not refresh the collateral oracle.";
  const price = status === "live" ? reading?.twap ?? null : null;
  return { reading, price, status, statusLabel: labels[status], feedError: error };
}

export function useNativeFeed() {
  const config = useRead(loadConfig, 30_000, sameConfig);
  const snapshot = useRead(loadSnapshot, 15_000);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, []);
  return { config: config.value, configError: config.failed ? "Could not refresh the market configuration." : undefined, now,
    ...collateralReading(config.value, snapshot.value, Boolean(snapshot.failed || config.failed), now) };
}
