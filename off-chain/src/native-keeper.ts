import type { BuiltTx } from "@meshsdk/core";
import { feedSources, providerUnavailable } from "./feed-failover.js";
import { type MarketInput, chainTime } from "./ledger.js";
import { createWalletFromEnv, type DweltEnv } from "./node.js";
import { DweltOracle, type NativeFeedDeployment } from "./oracle.js";
import { readSettings } from "./settings.js";

const targetWidth = 70_000;
const retryWidth = 105_000;
const minimumRemaining = 45_000;
const clockMargin = 2_000;

class UnusableTip extends Error {}

export function keeperWidth(tip: number, maximum: number, now = Date.now(), retry = false, eligibleAt = tip) {
  const lag = now - tip;
  if (lag < -clockMargin || maximum - lag < Math.min(minimumRemaining, maximum / 2)) {
    throw new UnusableTip("The chain tip leaves too little time for an observation.");
  }
  const elapsed = Math.max(0, now - Math.max(tip, eligibleAt));
  return Math.min(maximum, (retry ? retryWidth : targetWidth) + Math.ceil(elapsed / 1_000) * 1_000);
}

function checkWindow(built: BuiltTx, maximum: number) {
  const now = Date.now();
  if (!built.validity?.from || !built.validity.until || built.validity.from > now + clockMargin ||
      built.validity.until - now < Math.min(minimumRemaining, maximum / 2)) {
    throw new UnusableTip("Observation window too short after building. Refreshing the chain tip.");
  }
}

type Source = { oracle: DweltOracle; provider: MarketInput["provider"] };

export function keeperSources(primary: Source, backup?: () => Promise<Source>) {
  const fromSource = feedSources(async () => primary, backup,
    error => error instanceof UnusableTip || providerUnavailable(error));
  return <T>(read: (source: Source) => Promise<T>) => fromSource(async connect => read(await connect()));
}

export function nativeKeeper(primary: Source, env: DweltEnv, deployment: NativeFeedDeployment) {
  const preprod = deployment.network === "preprod" && env.provider.kind !== "yaci";
  let alternative: Source | undefined;
  const read = keeperSources(primary, preprod && env.provider.kind === "blockfrost" ? async () => {
    if (alternative) return alternative;
    const provider = { kind: "koios" as const, token: process.env.KOIOS_API_TOKEN?.trim() || undefined };
    const client = await createWalletFromEnv({ ...env, provider });
    const oracle = new DweltOracle({ ...client, network: "preprod", deployment });
    alternative = { provider: client.provider, oracle };
    return alternative;
  } : undefined);

  async function prepare(consumed: { observedAt: bigint; retryAt: number } | undefined,
    reference?: { txHash: string; outputIndex: number }, expired?: { txHash: string; outputIndex: number }) {
    return read(async ({ oracle, provider }) => {
      const [current, settings, tip] = await Promise.all([
        oracle.current(), readSettings(provider, oracle.settings), chainTime(provider),
      ]);
      const { params } = settings;
      if (params.paused || (consumed && current.datum.lastObservationMs <= consumed.observedAt && Date.now() < consumed.retryAt)) return;
      const eligibleAt = Number(current.datum.lastObservationUpperMs) + params.minGapMs;
      const now = Date.now();
      const wait = eligibleAt + (tip < eligibleAt ? clockMargin : 0) - now;
      if (preprod && wait > 0) return { waitMs: Math.min(30_000, Math.max(2_000, wait)) };
      if (!preprod && tip < eligibleAt) return { waitMs: 2_000 };
      const retry = expired?.txHash === current.utxo.input.txHash && expired.outputIndex === current.utxo.input.outputIndex;
      const width = preprod ? keeperWidth(tip, params.maxWidthMs, now, retry, eligibleAt) : undefined;
      const built = await oracle.observe(width, current, reference, preprod ? "eligible" : "tip");
      if (preprod) checkWindow(built, params.maxWidthMs);
      return { built, current, tip };
    });
  }
  return { prepare, read };
}
