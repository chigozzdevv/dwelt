import type { BuiltTx } from "@meshsdk/core";
import { providerUnavailable } from "./feed-failover.js";
import { type MarketInput, chainTime } from "./ledger.js";
import { createWalletFromEnv, type DweltEnv } from "./node.js";
import { DweltOracle, type NativeFeedDeployment } from "./oracle.js";
import { readSettings } from "./settings.js";

const targetWidth = 90_000;
const minimumRemaining = 45_000;

class UnusableTip extends Error {}

export function keeperWidth(tip: number, maximum: number, now = Date.now()) {
  const lag = now - tip;
  if (lag < -2_000 || maximum - lag < Math.min(minimumRemaining, maximum / 2)) {
    throw new UnusableTip("The chain tip leaves too little time for an observation.");
  }
  return Math.min(maximum, targetWidth + Math.ceil(Math.max(0, lag) / 1_000) * 1_000);
}

function checkWindow(built: BuiltTx, width: number) {
  const now = Date.now();
  if (!built.validity?.from || !built.validity.until || built.validity.from > now + 2_000 ||
      built.validity.until - now < Math.min(minimumRemaining, width / 2)) {
    throw new UnusableTip("Observation window too short after building. Refreshing the chain tip.");
  }
}

type Source = { oracle: DweltOracle; provider: MarketInput["provider"] };

export function keeperSources(primary: Source, backup?: () => Promise<Source>) {
  let retryBackupAt = 0;
  return async <T>(read: (source: Source) => Promise<T>): Promise<T> => {
    try {
      return await read(primary);
    } catch (error) {
      if (!backup || Date.now() < retryBackupAt || !(error instanceof UnusableTip || providerUnavailable(error))) throw error;
      try {
        return await read(await backup());
      } catch (second) {
        retryBackupAt = Date.now() + 60_000;
        throw new AggregateError([error, second], "Both Preprod providers failed. Retrying the primary.");
      }
    }
  };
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
    reference?: { txHash: string; outputIndex: number }) {
    return read(async ({ oracle, provider }) => {
      const [current, settings, tip] = await Promise.all([
        oracle.current(), readSettings(provider, oracle.settings), chainTime(provider),
      ]);
      const { params } = settings;
      if (params.paused || (consumed && current.datum.lastObservationMs <= consumed.observedAt && Date.now() < consumed.retryAt)) return;
      const width = preprod ? keeperWidth(tip, params.maxWidthMs) : undefined;
      if (BigInt(tip) < current.datum.lastObservationUpperMs + BigInt(params.minGapMs)) return;
      const built = await oracle.observe(width, current, reference);
      if (width !== undefined) checkWindow(built, width);
      return { built, current, tip };
    });
  }
  return { prepare, read };
}
