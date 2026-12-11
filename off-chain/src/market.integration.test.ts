import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { config as dotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { expect, it } from "vitest";

import { recordAdaDelivery, restoreAdaDelivery } from "./ada-delivery.js";
import { bootstrapFixtureFx, fxReportStatus, readFxOracle, updateFixtureFx } from "./fx.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, lovelace, outRef, resolveDevnetNetwork } from "./ledger.js";
import { DweltMarket } from "./market.js";
import { submitConfirmed, topupOnDevnet, waitUntil } from "./node.js";
import { type DirectMarketDeployment, fixtureMarketConfig, type MarketDeployment, registerFeed } from "./oracle.js";
import { bootstrapFixture, invertPoolSource, PRICE_SCALE, setFixtureReserves } from "./pool.js";
import { buildMarketPublication, createMarketPublisher, findMarketPublisher, marketPublisherOracle,
  type MarketQuote } from "./pool-publisher.js";
import { NIGHT_ADA_POOL } from "./pool-source.js";
import { FIXTURE_PARAMS, launchSettings } from "./settings.js";
import {
  adaPublisherOracle, buildAdaPublication, buildUsdPublication, createAdaPublisher, createPublisher,
  publisherOracle, readAdaPublisherEvidence, readPublisherEvidence,
} from "./usd-publisher.js";
import { type AdaTradeObservation, type LiveUsdQuote, reportFromAdaTrades } from "./usd-source.js";

if (existsSync("../.env")) dotenv({ path: "../.env", override: false });
const indexer = process.env.INDEXER_URL?.trim();
const admin = process.env.YACI_ADMIN_URL?.trim();
const strict = Boolean(process.env.CARDANO_INIT_REQUIRE_DEVNET);
const canRun = Boolean(indexer && admin && hasBundledBlueprint());

if (strict && !canRun) {
  it("has an indexer, faucet and the bundled on-chain blueprint", () => {
    throw new Error("The integration suite requires INDEXER_URL, YACI_ADMIN_URL, and `just build-on-chain`.");
  });
}

async function fundedWallet(provider: YaciProvider, amount: string) {
  const wallet = new MeshWallet({
    networkId: 0, fetcher: provider, submitter: provider,
    key: { type: "mnemonic", words: MeshWallet.brew() },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10");
  await topupOnDevnet(provider, address, amount);
  return wallet;
}

it.runIf(canRun)("mints and updates an authenticated NIGHT/ADA report on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const wallet = await fundedWallet(provider, "200");
  const network = await resolveDevnetNetwork(provider);
  const input = { network, provider, wallet };
  const deployment = await createMarketPublisher(input, "NIGHT/ADA");
  const oracle = marketPublisherOracle(deployment, network);
  const price = PRICE_SCALE * 2n / 5n;

  function quote(observedAtMs: bigint): MarketQuote {
    const start = observedAtMs - 900_000n;
    const points = [start, start + 450_000n, observedAtMs].map((time, index) => {
      const baseReserve = BigInt(index + 1) * 1_000_000_000_000n;
      return {
        txHash: time.toString(16).padStart(64, "0"), outputIndex: 0, observedAtMs: time,
        baseReserve, quoteReserve: baseReserve * 2n / 5n,
      };
    });
    return {
      report: { price, observedAtMs, expiresAtMs: observedAtMs + BigInt(oracle.maxAgeMs) },
      evidence: { pool: {
        identity: { script: NIGHT_ADA_POOL.poolScriptHash, policy: NIGHT_ADA_POOL.authPolicy, name: NIGHT_ADA_POOL.lpName },
        price, observedAtMs, windowStartMs: start, windowEndMs: observedAtMs, points,
      } },
      sourceValidFromMs: observedAtMs,
    };
  }

  const first = quote(BigInt(await chainTime(provider)) - 1_000n);
  const mint = await submitConfirmed(provider, await buildMarketPublication(input, deployment, first), "market");
  const current = await findMarketPublisher(provider, oracle);
  if (!current) throw new Error("The authenticated NIGHT/ADA report was not indexed.");
  expect(current.utxo.input.txHash).toBe(mint);
  expect(current.report).toEqual(first.report);
  expect(current.evidence).toEqual(first.evidence);
  await expect(buildMarketPublication(input, deployment, first, current)).rejects.toThrow(/no newer observation/);

  const next = quote(BigInt(await chainTime(provider)) - 1_000n);
  const update = await submitConfirmed(provider, await buildMarketPublication(input, deployment, next, current), "market");
  const latest = await findMarketPublisher(provider, oracle);
  expect(latest?.utxo.input.txHash).toBe(update);
  expect(latest?.utxo.output.amount).toEqual(current.utxo.output.amount);
  expect(latest?.report).toEqual(next.report);
}, 180_000);

it.runIf(canRun)("publishes, expires and renews Dwelt's USD reference on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const wallet = await fundedWallet(provider, "200");
  const network = await resolveDevnetNetwork(provider);
  const input = { provider, wallet, network };
  const deployment = await createPublisher(input);
  const oracle = publisherOracle(deployment, network);

  function quote(time: bigint, usdMicros: bigint): LiveUsdQuote {
    return {
      report: { stableUsdMicros: usdMicros, observedAtMs: time, expiresAtMs: time + 25_000n },
      observations: [{ venue: "gemini", pair: "USDC/USD", tradeId: time.toString(), observedAtMs: time, usdMicros },
        { venue: "bitstamp", pair: "USDC/USD", tradeId: time.toString(), observedAtMs: time + 1n, usdMicros }],
    };
  }

  const first = quote(BigInt(await chainTime(provider)) - 1_000n, 999_850n);
  const mint = await submitConfirmed(provider, await buildUsdPublication(input, deployment, first), "fx");
  const initial = await readFxOracle(provider, oracle);
  expect(initial.utxo.input.txHash).toBe(mint);
  expect(initial.report).toEqual(first.report);
  expect(readPublisherEvidence(initial)).toEqual(first.observations);
  await expect(buildUsdPublication(input, deployment, first, initial)).rejects.toThrow(/no newer observation/);
  await waitUntil(provider, Number(first.report.expiresAtMs) + 1_000);
  expect(fxReportStatus(initial.report, oracle.maxAgeMs, BigInt(await chainTime(provider)))).toBe("expired");

  const second = quote(BigInt(await chainTime(provider)) - 1_000n, 991_020n);
  const update = await submitConfirmed(provider, await buildUsdPublication(input, deployment, second, initial), "fx");
  const latest = await readFxOracle(provider, oracle);
  expect(latest.utxo.input.txHash).toBe(update);
  expect(latest.utxo.output.amount).toEqual(initial.utxo.output.amount);
  expect(latest.report).toEqual(second.report);
  expect(readPublisherEvidence(latest)).toEqual(second.observations);
}, 180_000);

it.runIf(canRun)("publishes Dwelt observations and settles isolated long and short positions on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  console.log("Funding fixture owner and trader wallets");
  const lp = await fundedWallet(provider, "10000");
  const trader = await fundedWallet(provider, "1000");
  const network = await resolveDevnetNetwork(provider);
  const input = { provider, network, wallet: lp };

  const settings = await launchSettings({ ...input, params: FIXTURE_PARAMS });
  await submitConfirmed(provider, settings.built, "settings");
  const fixture = await bootstrapFixture(input, 1_000_000_000n, 1_000_000_000n);
  await submitConfirmed(provider, fixture.built, "pool");
  const feedConfig = { settings: settings.deployment, source: fixture.source, poolAddress: fixture.poolAddress };
  const registration = await registerFeed(input, feedConfig);
  await submitConfirmed(provider, registration.built, "feed");
  const deployment: MarketDeployment = {
    ...feedConfig, ...fixtureMarketConfig(), maxStalenessMs: 38_000,
    feedName: registration.feedName, baseSymbol: "tDWLT", baseDecimals: 6,
  };
  const market = new DweltMarket({ ...input, deployment });
  const traderMarket = new DweltMarket({ ...input, wallet: trader, deployment });
  const observeNext = async () => {
    const { datum } = await market.oracle.current();
    await waitUntil(provider, Number(datum.lastObservationUpperMs) + FIXTURE_PARAMS.minGapMs);
    await submitConfirmed(provider, await market.observe(), "feed");
  };
  expect((await market.readPrice()).status).toBe("warming");

  const unusedHash = await submitConfirmed(provider, await market.createOffer(20_000_000n), "offer");
  const unused = (await market.listOffers()).find((value) => value.utxo.input.txHash === unusedHash)!;
  await submitConfirmed(provider, await market.withdrawOffer(unused));
  expect(await market.listOffers()).toHaveLength(0);
  console.log("Warming the oracle");
  await observeNext();
  await observeNext();
  expect((await market.readPrice()).twap).toBe(PRICE_SCALE);

  const open = async (side: "long" | "short") => {
    const hash = await submitConfirmed(provider, await market.createOffer(50_000_000n), "offer");
    const offer = (await market.listOffers()).find((item) => item.utxo.input.txHash === hash)!;
    await submitConfirmed(provider, await traderMarket.openPosition(offer, { side, size: 20_000_000n, margin: 10_000_000n }), "position");
  };
  console.log("Opening positions against two independently funded LP offers");
  await open("long");
  await open("short");
  expect(await market.listOffers()).toHaveLength(0);
  const opened = await market.listPositions();
  expect(opened).toHaveLength(2);
  expect(opened.every((value) => value.entryPrice === PRICE_SCALE && value.trader !== value.lp)).toBe(true);

  const moved = await setFixtureReserves(input, fixture.fixture, fixture.source, fixture.poolAddress,
    1_000_000_000n, 1_200_000_000n);
  await submitConfirmed(provider, moved, "pool");
  await observeNext();
  await observeNext();
  expect((await market.readPrice()).price).toBe(1_200_000_000_000n);

  console.log("Adding margin to a stale-priced position and refreshing the feed");
  const before = await market.oracle.current();
  await waitUntil(provider, Number(before.datum.lastObservationMs) + deployment.maxStalenessMs + 1_000);
  expect((await market.readPrice()).status).toBe("stale");
  const long = opened.find((position) => position.side === "long")!;
  await expect(traderMarket.closePosition(long)).rejects.toThrow(/validity window|fresh trading price/);
  const marginHash = await submitConfirmed(provider, await traderMarket.addMargin(long, 3_000_000n), "position");
  const updated = (await market.listPositions()).find((item) => item.utxo.input.txHash === marginHash)!;
  expect(updated.margin).toBe(13_000_000n);
  await observeNext();
  const after = await market.oracle.current();
  await waitUntil(provider, Number(after.datum.lastObservationMs) + deployment.windowMs);
  expect((await market.readPrice()).twap).toBeGreaterThan(PRICE_SCALE);

  const short = opened.find((item) => item.side === "short")!;
  const closeLong = await traderMarket.closePosition(updated);
  const closeShort = await traderMarket.closePosition(short);
  expect(closeLong.outputs.find((item) => !item.change)?.value.lovelace).toBeGreaterThan(updated.margin);
  expect(closeShort.outputs.find((item) => !item.change)?.value.lovelace).toBeLessThan(short.margin);
  await submitConfirmed(provider, closeLong);
  await submitConfirmed(provider, await traderMarket.closePosition(short));
  expect(await market.listPositions()).toHaveLength(0);
}, 420_000);

it.runIf(canRun)("settles and liquidates an ADA/USD market using two timestamped price legs", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const lp = await fundedWallet(provider, "10000");
  const trader = await fundedWallet(provider, "1000");
  const liquidator = await fundedWallet(provider, "50");
  const network = await resolveDevnetNetwork(provider);
  const input = { provider, network, wallet: lp };
  const settings = await launchSettings({ ...input, params: FIXTURE_PARAMS });
  await submitConfirmed(provider, settings.built, "settings");
  const fixture = await bootstrapFixture(input, 1_000_000_000n, 1_000_000_000n);
  await submitConfirmed(provider, fixture.built, "pool");
  const source = invertPoolSource(fixture.source);
  const fx = await bootstrapFixtureFx(input, { stableAsset: source.quote, priceMicros: 980_000n });
  await submitConfirmed(provider, fx.built, "fx");
  const config = { settings: settings.deployment, poolAddress: fixture.poolAddress, source };
  const registration = await registerFeed(input, { ...config, tracked: true });
  await submitConfirmed(provider, registration.built, "feed");
  const usd = { fx: { ...fx.oracle, maxAgeMs: 120_000 }, maxLeverage: 10, maintenanceBps: 500, outageMs: 121_000 };
  const deployment = { ...config, ...fixtureMarketConfig(), windowMs: 40_000, usd, baseSymbol: "ADA", baseDecimals: 6, feedName: registration.feedName };
  const market = new DweltMarket({ ...input, deployment });
  const trading = new DweltMarket({ ...input, deployment, wallet: trader });
  const liquidation = new DweltMarket({ ...input, deployment, wallet: liquidator });
  const observe = async () => {
    const { datum } = await market.oracle.current();
    await waitUntil(provider, Number(datum.lastObservationUpperMs) + FIXTURE_PARAMS.minGapMs);
    await submitConfirmed(provider, await market.observe(), "feed");
  };
  const offer = async () => {
    const hash = await submitConfirmed(provider, await market.createOffer(60_000_000n), "offer");
    return (await market.listOffers()).find((item) => item.utxo.input.txHash === hash)!;
  };
  await observe();
  expect((await market.readPrice()).changedAfter).toBe(0n);
  expect((await market.readPrice()).usd?.twap).toBeNull();
  await submitConfirmed(provider, await setFixtureReserves(input, fixture.fixture, source, fixture.poolAddress,
    1_100_000_000n, 1_100_000_000n), "pool");
  await observe();
  await submitConfirmed(provider, await updateFixtureFx(input, fx.fixture, 980_000n), "fx");
  const warmed = await market.oracle.current();
  await waitUntil(provider, Number(warmed.datum.checkpoints.at(-1)!.time) + deployment.windowMs);
  expect((await market.oracle.tradingPrice()).price).toBe(980_000_000_000n);
  const longOffer = await offer();
  await expect(trading.openPosition(longOffer, { side: "long", size: 50_000_001n, margin: 5_000_000n })).rejects.toThrow();
  await submitConfirmed(provider, await trading.openPosition(longOffer, { side: "long", size: 50_000_000n, margin: 5_000_000n }), "position");
  await submitConfirmed(provider, await trading.openPosition(await offer(), { side: "short", size: 30_000_000n, margin: 10_000_000n }), "position");
  await submitConfirmed(provider, await trading.openPosition(await offer(), { side: "long", size: 10_000_000n, margin: 10_000_000n }), "position");
  const positions = await trading.listPositions();
  const long = positions.find((p) => p.size === 50_000_000n)!;
  const short = positions.find((p) => p.side === "short")!;
  const remaining = positions.find((p) => p.size === 10_000_000n)!;
  expect(long.entryPrice).toBe(980_000_000_000n);
  await expect(liquidation.liquidatePosition(long)).rejects.toThrow();
  await submitConfirmed(provider, await updateFixtureFx(input, fx.fixture, 920_000n), "fx");
  const mark = await market.oracle.tradingPrice();
  expect(mark.price).toBe(920_000_000_000n);
  expect(mark.fxUtxo).toBeDefined();
  const liquidationHash = await submitConfirmed(provider, await liquidation.liquidatePosition(long));
  const payout = (await provider.fetchUTxOs(liquidationHash)).find((utxo) => deserializeAddress(utxo.output.address).pubKeyHash === long.trader);
  expect(payout?.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe("1739131");
  const lpPayout = (await provider.fetchUTxOs(liquidationHash)).find((utxo) => deserializeAddress(utxo.output.address).pubKeyHash === long.lp);
  expect(lpPayout?.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe("63260869");
  const close = await trading.closePosition(short);
  expect(close.outputs.find((item) => !item.change)?.value.lovelace).toBe(11_956_521n);
  await submitConfirmed(provider, close);

  await submitConfirmed(provider, await updateFixtureFx(input, fx.fixture, 920_000n, 8_000), "fx");
  const { report } = await readFxOracle(provider, usd.fx);
  await waitUntil(provider, Number(report.expiresAtMs) + 1_000);
  await expect(trading.closePosition(remaining)).rejects.toThrow();
  const topup = await submitConfirmed(provider, await trading.addMargin(remaining, 2_000_000n), "position");
  const updated = (await trading.listPositions()).find((p) => p.utxo.input.txHash === topup)!;
  await expect(market.exitOnOutage(updated)).rejects.toThrow();
  await waitUntil(provider, Number(report.expiresAtMs) + usd.outageMs + 1_000);
  await expect(liquidation.exitOnOutage(updated)).rejects.toThrow();
  const recovery = await market.exitOnOutage(updated);
  expect(recovery.outputs.find((item) => !item.change)?.value.lovelace).toBe(12_000_000n);
  await submitConfirmed(provider, recovery);
  expect(await market.listPositions()).toHaveLength(0);
}, 480_000);

it.runIf(canRun)("settles and recovers direct ADA/USD positions against the published AD report on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const publisher = await fundedWallet(provider, "200");
  const lp = await fundedWallet(provider, "200");
  const trader = await fundedWallet(provider, "200");
  const network = await resolveDevnetNetwork(provider);
  const publisherInput = { provider, network, wallet: publisher };
  const publisherDeployment = await createAdaPublisher(publisherInput);
  const feed = adaPublisherOracle(publisherDeployment, network);
  const usd = { maxLeverage: 4, maintenanceBps: 1_000, outageMs: 46_000 };
  const deployment: DirectMarketDeployment = {
    kind: "direct", baseSymbol: "ADA", baseDecimals: 6, feed: { ...feed, maxAgeMs: 45_000 }, usd,
  };
  const market = new DweltMarket({ provider, network, wallet: lp, deployment });
  const trading = new DweltMarket({ provider, network, wallet: trader, deployment });
  const reserve = 60_000_000n;
  const size = 20_000_000n;
  const margin = 10_000_000n;

  const publish = async (usdMicros: bigint, lifetimeMs: number, previous?: Awaited<ReturnType<typeof market.oracle.current>>) => {
    const observedAtMs = BigInt(await chainTime(provider)) - 1_000n;
    const observations: AdaTradeObservation[] = [
      { venue: "coinbase", pair: "ADA/USD", tradeId: "1", observedAtMs, usdMicros: usdMicros - 100n },
      { venue: "kraken", pair: "ADA/USD", tradeId: "2", observedAtMs: observedAtMs + 1n, usdMicros: usdMicros + 100n },
    ];
    const report = reportFromAdaTrades(observations, lifetimeMs);
    const built = await buildAdaPublication(publisherInput, publisherDeployment, { report, observations }, previous);
    const directory = mkdtempSync(join(tmpdir(), "dwelt-publication-"));
    const record = join(directory, "ada-pending.json");
    try {
      await recordAdaDelivery(built, feed.policyId, record);
      const restored = await restoreAdaDelivery(publisherInput, feed.policyId, record);
      expect(restored?.txHash).toBe(built.txHash);
      await expect.poll(async () => {
        const current = await market.oracle.current().catch(() => undefined);
        return (await restored!.check(await chainTime(provider), current?.utxo.input.txHash)).state;
      }, { timeout: 20_000, interval: 500 }).toBe("confirmed");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const current = await market.oracle.current();
    expect(current.utxo.input.txHash).toBe(built.txHash);
    expect(current.utxo.output.amount).toContainEqual({ unit: feed.policyId + "4144", quantity: "1" });
    expect(current.report).toEqual(report);
    expect(readAdaPublisherEvidence(current)).toEqual(observations);
    return current;
  };
  const assertReference = (built: BuiltTx, expectedRef: string) => {
    expect(built.referenceInputs.map(({ txHash, outputIndex }) => `${txHash}#${outputIndex}`)).toEqual([expectedRef]);
  };
  const assertPayouts = async (built: BuiltTx, expected: Record<string, bigint>) => {
    const hash = await submitConfirmed(provider, built);
    const payoutIndexes = new Set(built.outputs.filter(({ change }) => !change).map(({ outputIndex }) => outputIndex));
    const payouts = (await provider.fetchUTxOs(hash))
      .filter(({ input }) => payoutIndexes.has(input.outputIndex))
      .map((utxo) => [deserializeAddress(utxo.output.address).pubKeyHash, lovelace(utxo)]);
    expect(Object.fromEntries(payouts)).toEqual(expected);
  };

  for (const _ of [0, 1]) {
    await submitConfirmed(provider, await market.createOffer(reserve), "offer");
  }
  const [longOffer, shortOffer] = await market.listOffers();
  const first = await publish(500_000n, 38_000);
  const firstRef = outRef(first.utxo);
  expect(await market.readPrice()).toMatchObject({
    kind: "direct", status: "live", mark: 500_000_000_000n, comparison: null,
    feed: { outRef: firstRef, evidenceStatus: "verified" },
  });

  const openLong = await trading.openPosition(longOffer, { side: "long", size, margin });
  assertReference(openLong, firstRef);
  await submitConfirmed(provider, openLong, "position");
  const openShort = await trading.openPosition(shortOffer, { side: "short", size, margin });
  assertReference(openShort, firstRef);
  await submitConfirmed(provider, openShort, "position");
  const positions = await trading.listPositions();
  expect(positions).toHaveLength(2);
  const long = positions.find(({ side }) => side === "long")!;
  const short = positions.find(({ side }) => side === "short")!;
  expect(long.trader).toBe(deserializeAddress(await trader.getChangeAddress()).pubKeyHash);
  expect(long.lp).toBe(deserializeAddress(await lp.getChangeAddress()).pubKeyHash);
  expect(long.trader).not.toBe(long.lp);
  expect(long.entryPrice).toBe(500_000_000_000n);
  expect(short.entryPrice).toBe(long.entryPrice);

  await waitUntil(provider, Number(first.report.expiresAtMs) + 1_000);
  expect(await market.readPrice()).toMatchObject({ status: "expired", mark: null });
  await expect(trading.closePosition(long)).rejects.toThrow(/validity window|validity interval/);
  await expect(market.exitOnOutage(short)).rejects.toThrow(/configured duration/);
  const topUp = await trading.addMargin(short, 3_000_000n);
  expect(topUp.referenceInputs).toHaveLength(0);
  const updatedHash = await submitConfirmed(provider, topUp, "position");
  const updated = (await trading.listPositions()).find(({ utxo }) => utxo.input.txHash === updatedHash)!;
  expect(updated).toMatchObject({ margin: 13_000_000n, entryPrice: short.entryPrice, reserve });

  const second = await publish(625_000n, 35_000, first);
  const secondRef = outRef(second.utxo);
  expect(secondRef).not.toBe(firstRef);
  const close = await trading.closePosition(long);
  assertReference(close, secondRef);
  await assertPayouts(close, { [long.trader]: 14_000_000n, [long.lp]: 56_000_000n });

  await waitUntil(provider, Number(second.report.expiresAtMs) + usd.outageMs + 1_000);
  const recovery = await market.exitOnOutage(updated);
  assertReference(recovery, secondRef);
  await assertPayouts(recovery, { [updated.trader]: 13_000_000n, [updated.lp]: reserve });
  expect(await trading.listPositions()).toHaveLength(0);
}, 300_000);
