import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { type BuiltTx, type NetworkInput, TxBuilder } from "@meshsdk/core";

import { clearAdaDelivery, recordAdaDelivery, restoreAdaDelivery } from "./ada-delivery.js";
import { chainTime, type MarketInput, outRef } from "./ledger.js";
import { readPools, rulesFor } from "./reserves.js";
import { nativeKeeper } from "./native-keeper.js";
import {
  createProvider, createWalletFromEnv, type DweltEnv, loadDeployment, providerError, resolveNetwork,
  submitConfirmed, topupOnDevnet, waitForTx,
} from "./node.js";
import { buildFeedReference, DweltOracle, fixtureMarketConfig, isDirectMarket, type NativeFeedConfig, type NativeFeedDeployment,
  type PoolFeedState, registerNativeFeed } from "./oracle.js";
import { ADA, poolSample, PRICE_SCALE, readPool, sameAsset } from "./pool.js";
import { DEFAULT_PARAMS, type DweltParams, FIXTURE_PARAMS, launchSettings, ProtocolSettings, readSettings,
  type SettingsDeployment } from "./settings.js";
import { bootstrapTestPool, swapTestPool } from "./test-pool.js";

const NATIVE_FEED_FILE = "native-feed.json";
type NativeWallet = Awaited<ReturnType<typeof createWalletFromEnv>> & { network: NetworkInput };
type NativeSourceFile = Omit<NativeFeedConfig, "settings"> & { settings?: SettingsDeployment; applyDelay?: number };
type NativeDelivery = NonNullable<Awaited<ReturnType<typeof restoreAdaDelivery>>>;
type SettingsAction = "pause" | "unpause" | "apply-settings";

function show(value: unknown, pretty = true) {
  console.log(JSON.stringify(value, (_, member: unknown) => typeof member === "bigint" ? member.toString() : member,
    pretty ? 2 : undefined));
}

function nativeFeed(path: string): NativeFeedDeployment {
  const manifest = loadDeployment(path);
  if (!manifest || isDirectMarket(manifest) || manifest.feedVersion !== "native" || !manifest.network || manifest.usd) {
    throw new Error(`Expected a native feed manifest at ${path}. Run feed-register first.`);
  }
  return manifest as NativeFeedDeployment;
}

function nativeIdentity(oracle: DweltOracle, deployment: NativeFeedDeployment) {
  return {
    network: deployment.network, feedVersion: deployment.feedVersion,
    feedName: deployment.feedName, feedPolicy: oracle.policyId, feedAddress: oracle.address,
    unit: oracle.policyId + deployment.feedName,
  };
}

export async function changePoolSettings(
  context: NativeWallet, deployment: SettingsDeployment, action: SettingsAction, short: boolean,
) {
  const settings = new ProtocolSettings({ ...context, deployment });
  if (action === "apply-settings") {
    console.log(`Applied ${await submitConfirmed(context.provider, await settings.apply(), "settings")}.`);
    return;
  }
  const { params, datum } = await settings.read();
  const paused = action === "pause";
  if (params.paused === paused) throw new Error(`The current pause flag is already ${paused}.`);
  if (datum.next !== null) throw new Error("A Settings proposal is already pending. Apply it when it becomes eligible.");
  const pending = await settings.propose({ ...params, paused }, short ? 20_000 : 180_000);
  console.log(`Proposed ${await submitConfirmed(context.provider, pending.built, "settings")}. Apply after ${new Date(pending.applyAfter).toISOString()}.`);
}

async function ensureSettings(context: NativeWallet, stageFile: string, params: DweltParams, applyDelay: number) {
  const network = typeof context.network === "string" ? context.network : context.network.name;
  let saved: { network: string; deployment: SettingsDeployment; transaction: ReturnType<BuiltTx["toJSON"]> };
  let built: BuiltTx;
  if (existsSync(stageFile)) {
    saved = JSON.parse(readFileSync(stageFile, "utf8")) as typeof saved;
    if (saved.network !== network) throw new Error("The staged Settings launch belongs to a different network.");
    const settings = new ProtocolSettings({ ...context, deployment: saved.deployment });
    if (await settings.read().catch(() => undefined)) return saved.deployment;
    built = await new TxBuilder(context).restore(saved.transaction);
    if (!built.signedTx) throw new Error("The staged Settings launch is missing its signature.");
  } else {
    const launched = await launchSettings({ ...context, params, applyDelay });
    built = launched.built;
    await built.sign({ partial: false });
    saved = { network, deployment: launched.deployment, transaction: built.toJSON() };
    writeFileSync(stageFile, JSON.stringify(saved), { flag: "wx", mode: 0o600, flush: true });
  }
  const target = built.outputs.find(({ label }) => label === "settings")?.address;
  try {
    await built.submit({ signal: AbortSignal.timeout(8_000) });
  } catch (error) {
    console.error(`Checking staged Settings transaction ${built.txHash}: ${providerError(error)}`);
  }
  await waitForTx(context.provider, built.txHash, target);
  return saved.deployment;
}

export async function checkNativeDelivery(
  oracle: Pick<DweltOracle, "findCurrent">, provider: Pick<MarketInput["provider"], "get">, delivery: NativeDelivery,
) {
  const tip = await chainTime(provider);
  const current = await oracle.findCurrent();
  if (delivery.reference && current && current.utxo.input.txHash !== delivery.txHash &&
      current.datum.lastObservationMs > BigInt(delivery.reference.observedAtMs) &&
      (current.utxo.input.txHash !== delivery.reference.txHash || current.utxo.input.outputIndex !== delivery.reference.outputIndex)) {
    return { state: "superseded" as const };
  }
  const result = await delivery.check(tip, current?.utxo.input.txHash);
  // Only a post-expiry read of the original unspent input can bypass the indexer grace period.
  if (result.state === "pending" && tip >= result.validUntilMs && current && delivery.reference &&
      current.utxo.input.txHash === delivery.reference.txHash &&
      current.utxo.input.outputIndex === delivery.reference.outputIndex &&
      current.datum.lastObservationMs === BigInt(delivery.reference.observedAtMs)) {
    return { state: "expired" as const };
  }
  return result;
}

async function confirmDelivery(oracle: DweltOracle, provider: MarketInput["provider"], delivery: NativeDelivery, file: string) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const result = await checkNativeDelivery(oracle, provider, delivery);
      if (result.state !== "pending") {
        clearAdaDelivery(file);
        return result.state;
      }
    } catch (error) {
      console.error(providerError(error));
    }
    await sleep(2_000);
  }
  throw new Error(`Feed transaction ${delivery.txHash} is awaiting confirmation. Re-run the command to resume it.`);
}

async function configForRegistration(context: NativeWallet, env: DweltEnv, sourcePath: string, stage: string): Promise<NativeFeedConfig> {
  const { provider } = context;
  if (sourcePath === "fixture") {
    if (env.provider.kind !== "yaci" || !env.provider.adminUrl) throw new Error("A fixture feed needs the local Yaci faucet.");
    const address = await context.wallet.getChangeAddress();
    await topupOnDevnet(provider, address, "10");
    await topupOnDevnet(provider, address, "5000");
    const settings = await ensureSettings(context, stage, { ...FIXTURE_PARAMS, maxMoveBpsPerMin: DEFAULT_PARAMS.maxMoveBpsPerMin }, 0);
    const fixture = await bootstrapTestPool(context, { token: 500_000_000n, ada: 1_000_000_000n });
    await submitConfirmed(provider, fixture.built, "pool");
    return { settings, source: fixture.source, poolAddress: fixture.poolAddress, fixture: fixture.deployment,
      baseSymbol: "tDWLT", baseDecimals: 6, quoteSymbol: "ADA", quoteDecimals: 6, ...fixtureMarketConfig() };
  }
  const manifest = JSON.parse(readFileSync(sourcePath, "utf8")) as NativeSourceFile;
  const { poolAddress, source, baseSymbol, baseDecimals, quoteSymbol, quoteDecimals, windowMs, maxStalenessMs, warmup } = manifest;
  const isValidDecimals = (v: number | undefined) => v !== undefined && Number.isSafeInteger(v) && v >= 0 && v <= 30;
  if (!poolAddress || !source?.base || !source?.quote || !baseSymbol || !isValidDecimals(baseDecimals) ||
      ![windowMs, maxStalenessMs, warmup].every(n => Number.isSafeInteger(n) && n > 0) || warmup > 36 ||
      (!sameAsset(source.quote, ADA) && (!quoteSymbol || !isValidDecimals(quoteDecimals))) ||
      (quoteDecimals !== undefined && !isValidDecimals(quoteDecimals))) {
    throw new Error("Invalid pool identity, asset units, price window or feed freshness configuration.");
  }
  if (manifest.aggregation !== undefined) {
    await readPools(provider, rulesFor(manifest), await chainTime(provider));
  } else {
    const pool = await readPool(provider, poolAddress, source);
    if (!manifest.settings && poolSample(pool, source).depth < BigInt(DEFAULT_PARAMS.minDepth)) {
      throw new Error("The selected pool falls below the public feed's minimum depth.");
    }
  }
  const settings = manifest.settings ??
    await ensureSettings(context, stage, DEFAULT_PARAMS, manifest.applyDelay ?? (env.provider.kind === "yaci" ? 0 : 3_600_000));
  return { settings, source, poolAddress, aggregation: manifest.aggregation, baseSymbol, baseDecimals, quoteSymbol: quoteSymbol ?? "ADA",
    quoteDecimals: quoteDecimals ?? 6, windowMs, maxStalenessMs, warmup };
}

async function register(env: DweltEnv, sourcePath: string | undefined, path: string) {
  if (!sourcePath) throw new Error("Usage: feed-register <source-config.json|fixture> [feed-manifest.json]");
  const client = await createWalletFromEnv(env);
  const { provider } = client;
  const context = { ...client, network: await resolveNetwork(env, provider) };
  const file = `${path}.pending.json`;
  const stage = `${path}.settings-pending.json`;
  let deployment: NativeFeedDeployment;
  let built: BuiltTx | undefined;
  if (existsSync(path)) {
    deployment = nativeFeed(path);
  } else {
    if (existsSync(file)) throw new Error("A pending feed transaction needs its original manifest to resume.");
    const config = await configForRegistration(context, env, sourcePath, stage);
    ({ built, deployment } = await registerNativeFeed(context, config));
    writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`, { flag: "wx", flush: true });
    rmSync(stage, { force: true });
  }
  const oracle = new DweltOracle({ ...context, deployment });
  const identity = nativeIdentity(oracle, deployment);
  const [pending, current] = await Promise.all([restoreAdaDelivery(context, identity.unit, file), oracle.findCurrent()]);
  if (current) {
    if (pending && !pending.reference) clearAdaDelivery(file);
    show({ ...identity, manifest: path, feedOutRef: outRef(current.utxo) });
    return;
  }
  if (pending?.reference) throw new Error("A signed observation is pending. Wait for the registered feed to be indexed.");
  let delivery = pending;
  if (!delivery) {
    if (!built) {
      if (!deployment.registrationSeed) throw new Error("The feed is missing and this manifest has no registration seed.");
      const registration = await registerNativeFeed(context, deployment, deployment.registrationSeed);
      if (registration.deployment.feedName !== deployment.feedName) throw new Error("The recovered seed does not match the saved feed.");
      built = registration.built;
    }
    delivery = await recordAdaDelivery(built, identity.unit, file);
  }
  const state = await confirmDelivery(oracle, provider, delivery, file);
  if (state !== "confirmed") throw new Error(`Feed registration ${delivery.txHash} ${state}. Re-run feed-register to retry the saved identity.`);
  show({ ...identity, manifest: path, txHash: delivery.txHash, feedOutRef: outRef((await oracle.current()).utxo) });
}

type ScriptRef = Awaited<ReturnType<typeof buildFeedReference>>["reference"];

function readReference(path: string, unit: string): ScriptRef | undefined {
  if (!existsSync(path)) return;
  const saved = JSON.parse(readFileSync(path, "utf8"));
  if (saved?.unit !== unit || typeof saved.txHash !== "string" || !/^[a-f0-9]{64}$/.test(saved.txHash) ||
      !Number.isSafeInteger(saved.outputIndex) || saved.outputIndex < 0) {
    throw new Error("The keeper reference does not identify an output for this feed.");
  }
  return { txHash: saved.txHash, outputIndex: saved.outputIndex };
}

async function publishReference(
  context: NativeWallet, deployment: NativeFeedDeployment, oracle: DweltOracle, unit: string, path: string,
) {
  const file = `${path}.reference.json`;
  const stage = `${path}.reference-pending.json`;
  const existing = readReference(file, unit);
  if (existing) {
    await oracle.referenceWitness(existing);
    const pending = readReference(stage, unit);
    if (pending?.txHash === existing.txHash && pending.outputIndex === existing.outputIndex) rmSync(stage);
    return existing;
  }
  if (existsSync(`${path}.pending.json`)) throw new Error("Wait for the pending feed transaction before publishing a script.");
  await oracle.current();
  let built: BuiltTx;
  let reference: ScriptRef;
  const address = await context.wallet.getChangeAddress();
  const pending = readReference(stage, unit);
  if (pending) {
    reference = pending;
    const saved = JSON.parse(readFileSync(stage, "utf8"));
    built = await new TxBuilder(context).restore(saved.transaction);
    if (!built.signedTx || built.txHash !== reference.txHash) throw new Error("The staged reference transaction is invalid.");
    const output = built.outputs.find(item => item.outputIndex === reference.outputIndex);
    if (!output || output.address !== address || output.script?.type !== "plutus" ||
        output.script.version !== "V3" || output.script.hash !== oracle.policyId) {
      throw new Error("The staged output does not match the keeper and feed validator.");
    }
  } else {
    ({ built, reference } = await buildFeedReference(context, deployment));
    await built.sign({ partial: false });
    writeFileSync(stage, JSON.stringify({ unit, ...reference, transaction: built.toJSON() }),
      { flag: "wx", mode: 0o600, flush: true });
  }
  try {
    await built.submit({ signal: AbortSignal.timeout(8_000) });
  } catch (error) {
    console.error(`Checking reference transaction ${built.txHash}: ${providerError(error)}`);
  }
  await waitForTx(context.provider, built.txHash, address);
  await oracle.referenceWitness(reference);
  writeFileSync(file, JSON.stringify({ unit, ...reference }) + "\n", { flag: "wx", mode: 0o600, flush: true });
  rmSync(stage, { force: true });
  return reference;
}

export async function runNativeCommand(command: string, args: string[], env: DweltEnv) {
  if (command === "feed-register") {
    await register(env, args[0], args[1] ?? NATIVE_FEED_FILE);
    return;
  }
  const path = args[0] ?? NATIVE_FEED_FILE;
  const deployment = nativeFeed(path);
  const readOnly = command === "feed-read" || command === "feed-status";
  const client = readOnly ? { provider: createProvider(env.provider), wallet: undefined } : await createWalletFromEnv(env);
  const { provider } = client;
  const context = { ...client, network: await resolveNetwork(env, provider) };
  const oracle = new DweltOracle({ ...context, deployment });
  const identity = nativeIdentity(oracle, deployment);
  if (readOnly) {
    const windowMs = args[1] === undefined ? undefined : Number(args[1]);
    if (windowMs !== undefined && !/^\d+$/.test(args[1])) throw new Error("The window is a whole number of milliseconds.");
    show({ ...identity, priceScale: PRICE_SCALE, source: deployment.source, aggregation: deployment.aggregation,
      baseSymbol: deployment.baseSymbol, baseDecimals: deployment.baseDecimals,
      quoteSymbol: deployment.quoteSymbol, quoteDecimals: deployment.quoteDecimals, ...await oracle.read({ windowMs }) });
    return;
  }
  if (command === "feed-reference") {
    if (!context.wallet) throw new Error("Connect the keeper wallet.");
    const reference = await publishReference({ ...context, wallet: context.wallet }, deployment, oracle, identity.unit, path);
    show({ ...identity, reference });
    return;
  }
  if (command === "feed-pause" || command === "feed-unpause" || command === "feed-apply-settings") {
    if (!context.wallet) throw new Error("Connect the Settings owner wallet.");
    await changePoolSettings({ ...context, wallet: context.wallet }, deployment.settings,
      command.slice(5) as SettingsAction, env.provider.kind === "yaci");
    return;
  }
  if (command === "feed-swap") {
    const [, from, amount, minimum] = args;
    if (!deployment.fixture || env.provider.kind !== "yaci") throw new Error("This swap command uses the local test pool.");
    if ((from !== "ada" && from !== "token") || !/^\d+$/.test(amount ?? "") ||
        (minimum !== undefined && !/^\d+$/.test(minimum))) {
      throw new Error("Usage: feed-swap <feed-manifest.json> <ada|token> <atomic-amount-in> [atomic-minimum-out]");
    }
    const { built, amountOut } = await swapTestPool(context, deployment.fixture, from, BigInt(amount),
      minimum === undefined ? undefined : BigInt(minimum));
    show({ txHash: await submitConfirmed(provider, built, "pool"), amountOut });
    return;
  }
  const file = `${path}.pending.json`;
  const script = () => {
    if (existsSync(`${path}.reference-pending.json`)) throw new Error("Resume feed-reference before signing an observation.");
    return readReference(`${path}.reference.json`, identity.unit);
  };
  const record = (current: PoolFeedState, built: BuiltTx) => recordAdaDelivery(built, identity.unit, file, {
    ...current.utxo.input, observedAtMs: current.datum.lastObservationMs.toString(),
  });
  let delivery = await restoreAdaDelivery(context, identity.unit, file);
  if (command === "feed-observe") {
    if (!delivery) {
      const current = await oracle.current();
      delivery = await record(current, await oracle.observe(undefined, current, script()));
    }
    const state = await confirmDelivery(oracle, provider, delivery, file);
    if (state === "expired") throw new Error(`Observation ${delivery.txHash} expired before confirmation.`);
    show({ ...identity, txHash: delivery.txHash, observation: state });
    return;
  }
  const keeper = nativeKeeper({ oracle, provider }, env, deployment);
  let consumed: { observedAt: bigint; retryAt: number } | undefined;
  let expired: NativeDelivery["reference"];
  for (;;) {
    let delay = env.provider.kind === "yaci" ? 2_000 : 5_000;
    try {
      delivery ??= await restoreAdaDelivery(context, identity.unit, file);
      let signedAtTip: number | undefined;
      if (!delivery) {
        const next = await keeper.prepare(consumed, script(), expired);
        if (next?.waitMs !== undefined) {
          delay = next.waitMs;
        } else if (next) {
          delivery = await record(next.current, next.built);
          signedAtTip = next.tip;
        }
      }
      if (delivery) {
        const pending = delivery;
        const result = signedAtTip === undefined
          ? await keeper.read(source => checkNativeDelivery(source.oracle, source.provider, pending))
          : await pending.check(signedAtTip);
        if (result.state !== "pending") {
          if (result.state !== "expired" && delivery.reference) {
            // A lagging indexer can briefly return the spent input again after confirmation.
            consumed = { observedAt: BigInt(delivery.reference.observedAtMs), retryAt: Date.now() + 30_000 };
          }
          show({ ...identity, txHash: delivery.txHash, observation: result.state }, false);
          clearAdaDelivery(file);
          expired = result.state === "expired" ? delivery.reference : undefined;
          delivery = undefined;
          if (expired) continue;
        } else {
          delay = Math.min(delay, 3_000);
          if (result.deliveryError) console.error(`Observation ${delivery.txHash}: ${result.deliveryError}`);
        }
      }
    } catch (error) {
      console.error(providerError(error));
    }
    await sleep(delay);
  }
}
