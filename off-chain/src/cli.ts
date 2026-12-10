import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { hasBundledBlueprint } from "./blueprint.js";
import { outRef } from "./ledger.js";
import { type Side } from "./market.js";
import {
  connectMarket, createWalletFromEnv, DEPLOYMENT_FILE, loadDeployment, loadEnv,
  resolveNetwork, saveDeployment, submitConfirmed, topupOnDevnet, waitUntil,
} from "./node.js";
import { type FeedConfig, fixtureMarketConfig, type MarketConfig, type MarketDeployment, registerFeed } from "./oracle.js";
import { bootstrapFixture, setFixtureReserves } from "./pool.js";
import { inspectPreprod } from "./preprod.js";
import { DEFAULT_PARAMS, FIXTURE_PARAMS, launchSettings, ProtocolSettings, readSettings } from "./settings.js";

const decimal = (n: unknown) => typeof n === "bigint" ? n.toString() : n;
function show(value: unknown): void {
  console.log(JSON.stringify(value, (_key, v: unknown) => decimal(v), 2));
}

function environment() {
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled. Run `just build-on-chain` first.");
  const result = loadEnv();
  if (!result.ok) throw new Error(`Missing configuration: ${result.missing.join(", ")}. See off-chain/.env.example.`);
  if (result.env.network === "mainnet" && result.env.provider.kind !== "yaci") {
    throw new Error("Use Preprod, Preview, or the local devnet for the demo.");
  }
  return result.env;
}

function deployment() {
  const active = loadDeployment();
  if (!active) throw new Error(`No ${DEPLOYMENT_FILE}. Deploy with deploy-fixture or deploy first.`);
  return active;
}

type SourceConfig = Omit<FeedConfig, "settings"> & MarketConfig & {
  baseSymbol: string;
  baseDecimals: number;
  applyDelay?: number;
};

async function deploy(mode: "fixture" | "dex", sourcePath?: string) {
  if (loadDeployment()) throw new Error(`${DEPLOYMENT_FILE} already exists. Keep a copy before deploying another market.`);
  const env = environment();
  if (mode === "fixture" && (env.provider.kind !== "yaci" || !env.provider.adminUrl)) {
    throw new Error("Fixture deployment needs a running local devnet with a faucet.");
  }
  if (mode === "dex" && !sourcePath) throw new Error("Usage: deploy <path-to-source-config.json>");
  const manifest: SourceConfig | undefined = sourcePath
    ? JSON.parse(readFileSync(sourcePath, "utf8")) as SourceConfig
    : undefined;
  if (manifest && (!manifest.poolAddress || !manifest.source || !manifest.baseSymbol ||
    !Number.isSafeInteger(manifest.baseDecimals) || manifest.baseDecimals < 0 || manifest.baseDecimals > 30 ||
    ![manifest.windowMs, manifest.maxStalenessMs, manifest.warmup].every((n) => Number.isSafeInteger(n) && n > 0) ||
    manifest.warmup > 36 || manifest.source.quote.policyId !== "" || manifest.source.quote.tokenName !== "")) {
    throw new Error("The market source must be a complete configuration with ADA as quote.");
  }
  const { wallet, provider } = await createWalletFromEnv(env);
  if (mode === "fixture") {
    const address = await wallet.getChangeAddress();
    await topupOnDevnet(provider, address, "10");
    await topupOnDevnet(provider, address, "10000");
    await topupOnDevnet(provider, address, "10000");
  }
  const network = await resolveNetwork(env, provider);
  const input = { wallet, provider, network };
  const { built, deployment: settings } = await launchSettings({
    ...input, params: mode === "fixture" ? FIXTURE_PARAMS : DEFAULT_PARAMS,
    applyDelay: mode === "fixture" ? 0 : manifest?.applyDelay ?? 3_600_000,
  });
  console.log(`Settings transaction ${built.txHash}`);
  await submitConfirmed(provider, built, "settings");

  const fixture = mode === "fixture" ? await bootstrapFixture(input, 1_000_000_000n, 1_000_000_000n) : undefined;
  if (fixture) {
    console.log(`Fixture pool transaction ${fixture.built.txHash}`);
    await submitConfirmed(provider, fixture.built, "pool");
  }
  const source = fixture?.source ?? manifest!.source;
  const poolAddress = fixture?.poolAddress ?? manifest!.poolAddress;
  const { built: registration, feedName } = await registerFeed(input, { settings, source, poolAddress });
  const market: MarketDeployment = {
    settings, source, poolAddress, feedName,
    ...fixtureMarketConfig(),
    ...(manifest && { windowMs: manifest.windowMs, maxStalenessMs: manifest.maxStalenessMs, warmup: manifest.warmup }),
    baseSymbol: manifest?.baseSymbol ?? "tDWLT", baseDecimals: manifest?.baseDecimals ?? 6,
    ...(fixture && { fixture: fixture.fixture }),
  };
  saveDeployment(market);
  console.log(`Feed registration ${registration.txHash}. Saved ${DEPLOYMENT_FILE}.`);
  await submitConfirmed(provider, registration, "feed");
}

function quantity(value: string | undefined, label: string): bigint {
  if (!value || !/^\d+$/.test(value) || BigInt(value) <= 0n) throw new Error(`${label} must be a positive whole number.`);
  return BigInt(value);
}

async function main() {
  const [command = "status", ...args] = process.argv.slice(2);
  if (command === "inspect-preprod") {
    const report = await inspectPreprod();
    show(report);
    if (!report.lookupsComplete) process.exitCode = 1;
    return;
  }
  if (command === "deploy-fixture" || command === "deploy") {
    await deploy(command === "deploy-fixture" ? "fixture" : "dex", args[0]);
    return;
  }
  if (command === "status" && (!hasBundledBlueprint() || !loadDeployment())) {
    console.log(!hasBundledBlueprint() ? "No blueprint bundled. Run `just build-on-chain` first."
      : `No market deployment saved. See deploy-fixture or deploy.`);
    return;
  }
  const config = deployment();
  const env = environment();
  const context = await connectMarket(env, config);
  const { market, provider } = context;
  const offer = async (id: string) => {
    const result = (await market.listOffers()).find((value) => outRef(value.utxo) === id);
    if (!result) throw new Error(`Open LP offer ${id} was not found.`);
    return result;
  };
  const position = async (id: string) => {
    const result = (await market.listPositions()).find((value) => outRef(value.utxo) === id);
    if (!result) throw new Error(`Open position ${id} was not found.`);
    return result;
  };
  switch (command) {
    case "status":
      show({ market: market.address, feed: market.oracle.address, ...await market.readPrice() });
      return;
    case "list":
      show({ offers: await market.listOffers(), positions: await market.listPositions() });
      return;
    case "observe":
      console.log(await submitConfirmed(provider, await market.observe(), "feed"));
      return;
    case "keeper":
      for (;;) {
        try {
          const [{ datum }, settings] = await Promise.all([
            market.oracle.current(), readSettings(provider, market.oracle.settings),
          ]);
          if (settings.params.paused) {
            await sleep(5_000);
            continue;
          }
          await waitUntil(provider, Number(datum.lastObservationUpperMs) + settings.params.minGapMs);
          console.log(`Published ${await submitConfirmed(provider, await market.observe(), "feed")}`);
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          await sleep(5_000);
        }
      }
    case "offer":
      console.log(await submitConfirmed(provider, await market.createOffer(quantity(args[0], "Reserve")), "offer"));
      return;
    case "withdraw":
      console.log(await submitConfirmed(provider, await market.withdrawOffer(await offer(args[0]))));
      return;
    case "open":
      console.log(await submitConfirmed(provider, await market.openPosition(await offer(args[0]), {
        side: args[1] as Side, size: quantity(args[2], "Size"), margin: quantity(args[3], "Margin"),
      }), "position"));
      return;
    case "margin":
      console.log(await submitConfirmed(provider, await market.addMargin(await position(args[0]), quantity(args[1], "Amount")), "position"));
      return;
    case "close":
      console.log(await submitConfirmed(provider, await market.closePosition(await position(args[0]))));
      return;
    case "fixture-reserves":
      if (!config.fixture || env.provider.kind !== "yaci") throw new Error("Fixture reserves can only change on a local fixture market.");
      console.log(await submitConfirmed(provider, await setFixtureReserves(
        context, config.fixture, config.source, config.poolAddress,
        quantity(args[0], "Base reserve"), quantity(args[1], "ADA reserve"),
      ), "pool"));
      return;
    case "pause":
    case "unpause": {
      const settings = new ProtocolSettings({ ...context, deployment: config.settings });
      const { params, datum } = await settings.read();
      const paused = command === "pause";
      if (params.paused === paused) throw new Error(`The current pause flag is already ${paused}.`);
      if (datum.next !== null) throw new Error("A Settings proposal is already pending. Run apply-settings when it becomes eligible.");
      const pending = await settings.propose({ ...params, paused }, env.provider.kind === "yaci" ? 20_000 : 180_000);
      console.log(`Proposed ${await submitConfirmed(provider, pending.built, "settings")}. Apply after ${new Date(pending.applyAfter).toISOString()}.`);
      return;
    }
    case "apply-settings": {
      const settings = new ProtocolSettings({ ...context, deployment: config.settings });
      console.log(await submitConfirmed(provider, await settings.apply(), "settings"));
      return;
    }
    default:
      throw new Error("Use status | inspect-preprod | deploy-fixture | deploy | observe | keeper | list | offer | withdraw | open | margin | close | fixture-reserves | pause | unpause | apply-settings.");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
