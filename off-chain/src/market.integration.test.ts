import { existsSync } from "node:fs";

import { config as dotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { resolveDevnetNetwork } from "./ledger.js";
import { DweltMarket } from "./market.js";
import { submitConfirmed, topupOnDevnet, waitUntil } from "./node.js";
import { fixtureMarketConfig, type MarketDeployment, registerFeed } from "./oracle.js";
import { bootstrapFixture, PRICE_SCALE, setFixtureReserves } from "./pool.js";
import { FIXTURE_PARAMS, launchSettings } from "./settings.js";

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

it.runIf(canRun)("publishes Dwelt observations and settles isolated long and short positions on the devnet", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  async function fundedWallet(amount: string) {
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
  console.log("Funding fixture owner and trader wallets");
  const lp = await fundedWallet("10000");
  const trader = await fundedWallet("1000");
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
