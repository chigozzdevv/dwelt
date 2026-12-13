import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { config as dotenv } from "dotenv";
import { deserializeAddress, MeshWallet, output, TxBuilder, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, resolveDevnetNetwork } from "./ledger.js";
import { bootstrapLending, DweltLending, lendingQuotePayload, type LendingSignedQuote } from "./lending.js";
import { submitConfirmed, topupOnDevnet, waitUntil } from "./node.js";
import { DweltOracle, registerNativeFeed } from "./oracle.js";
import { PRICE_SCALE } from "./pool.js";
import { FIXTURE_PARAMS, launchSettings } from "./settings.js";
import { bootstrapTestPool, swapTestPool } from "./test-pool.js";

if (existsSync("../.env")) dotenv({ path: "../.env", override: false });
const indexer = process.env.INDEXER_URL?.trim();
const admin = process.env.YACI_ADMIN_URL?.trim();
const canRun = Boolean(indexer && admin && hasBundledBlueprint());

if (process.env.CARDANO_INIT_REQUIRE_DEVNET && !canRun) {
  it("requires a running indexer, faucet and blueprint for lending", () => {
    throw new Error("The lending ledger test requires INDEXER_URL, YACI_ADMIN_URL and the bundled blueprint.");
  });
}

it.runIf(canRun).each([
  { baseSymbol: "tMIN", baseDecimals: 0, multiplier: 20n, anchored: false },
  { baseSymbol: "tUSDM", baseDecimals: 6, multiplier: 1n, anchored: true },
])("settles $baseSymbol-style shared loans, repayments and liquidations on the ledger", async ({
  baseSymbol, baseDecimals, multiplier, anchored,
}) => {
  const collateral = (amount: bigint) => amount * multiplier;
  const provider = new YaciProvider(indexer!, admin!);
  const network = await resolveDevnetNetwork(provider);
  async function funded(ada: string) {
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider,
      key: { type: "mnemonic", words: MeshWallet.brew() } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    await topupOnDevnet(provider, address, "10");
    await topupOnDevnet(provider, address, ada);
    return wallet;
  }
  const owner = await funded("2500");
  const firstLender = await funded("150");
  const secondLender = await funded("150");
  const borrower = await funded("250");
  const liquidator = await funded("250");
  const input = { provider, network, wallet: owner };
  async function confirm(built: BuiltTx, action: string) {
    if (built.outputs.some(output => output.label === "pool")) {
      const checks = await provider.evaluateTx(built.tx);
      expect(checks.length, action).toBeGreaterThan(0);
      expect(checks, action).toHaveLength(built.redeemers.length);
    }
    const hash = await submitConfirmed(provider, built);
    console.log(JSON.stringify({ baseSymbol, action, transaction: hash }));
    return hash;
  }

  const params = { ...FIXTURE_PARAMS, maxMoveBpsPerMin: 10_000 };
  const settings = await launchSettings({ ...input, params, applyDelay: 0 });
  await confirm(settings.built, "settings");
  const fixture = await bootstrapTestPool(input, { ada: 1_000_000_000n, token: collateral(1_000_000_000n) });
  await confirm(fixture.built, "source-pool");
  const native = await registerNativeFeed(input, { settings: settings.deployment, source: fixture.source,
    poolAddress: fixture.poolAddress, baseSymbol, baseDecimals, quoteSymbol: "ADA", quoteDecimals: 6,
    windowMs: 28_000, maxStalenessMs: 90_000, warmup: 2 });
  await confirm(native.built, "native-feed");
  const oracle = new DweltOracle({ ...input, deployment: native.deployment });
  const reporter = generateKeyPairSync("ed25519");
  const reporterKey = reporter.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const launched = await bootstrapLending(input, native.deployment, anchored ? { reporterKey } : {});
  await confirm(launched.built, "lending-pool");
  const pool = new DweltLending({ ...input, deployment: launched.deployment });
  const lenderA = new DweltLending({ ...input, wallet: firstLender, deployment: launched.deployment });
  const lenderB = new DweltLending({ ...input, wallet: secondLender, deployment: launched.deployment });
  const loans = new DweltLending({ ...input, wallet: borrower, deployment: launched.deployment });
  const liquidation = new DweltLending({ ...input, wallet: liquidator, deployment: launched.deployment });
  const collateralUnit = fixture.source.base.policyId + fixture.source.base.tokenName;
  await confirm(await new TxBuilder(input).build([output({ address: await borrower.getChangeAddress(),
    value: { lovelace: 3_000_000n, [collateralUnit]: collateral(500_000_000n) } })], { payer: owner }), "borrower-collateral");
  await confirm(await lenderA.supply(60_000_000n), "first-lender-supply");
  await confirm(await lenderB.supply(60_000_000n), "second-lender-supply");
  expect((await pool.snapshot()).pool).toMatchObject({ cash: 120_000_000n, debt: 0n, shares: 120_000_000n });
  await expect(loans.borrow(100_000_000n, collateral(200_000_000n))).rejects.toThrow();

  async function observe() {
    const { datum } = await oracle.current();
    await waitUntil(provider, Number(datum.lastObservationUpperMs) + params.minGapMs);
    await confirm(await oracle.observe(), "observe");
  }
  async function warm() {
    for (let attempt = 0; (await oracle.read()).status !== "live" && attempt < 10; attempt++) await observe();
    expect((await oracle.read()).status).toBe("live");
  }
  await warm();
  await confirm(await loans.borrow(100_000_000n, collateral(200_000_000n)), "borrow-across-lenders");
  let snapshot = await pool.snapshot();
  expect(snapshot.pool).toMatchObject({ cash: 20_500_000n, debt: 100_000_000n, shares: 120_000_000n });
  expect(snapshot.loans).toHaveLength(1);
  let loan = snapshot.loans[0];
  await expect(liquidation.liquidate(loan)).rejects.toThrow();
  await expect(lenderA.withdraw(snapshot.receipts[0], snapshot.receipts[0].shares)).rejects.toThrow();
  await confirm(await loans.repay(loan, 20_000_000n), "partial-repayment");
  loan = (await pool.snapshot()).loans[0];
  await confirm(await loans.adjustCollateral(loan, collateral(-50_000_000n)), "withdraw-excess-collateral");
  loan = (await pool.snapshot()).loans[0];
  await expect(loans.adjustCollateral(loan, collateral(-60_000_000n))).rejects.toThrow();
  await confirm(await loans.adjustCollateral(loan, collateral(20_000_000n)), "top-up-collateral");
  loan = (await pool.snapshot()).loans[0];
  await confirm(await loans.repay(loan, loan.debt), "full-repayment");
  snapshot = await pool.snapshot();
  expect(snapshot.loans).toHaveLength(0);
  expect(snapshot.pool).toMatchObject({ cash: 120_500_000n, debt: 0n });
  const lenderKey = deserializeAddress(await firstLender.getChangeAddress()).pubKeyHash!;
  const receiptA = snapshot.receipts.find(receipt => receipt.lender === lenderKey)!;
  await confirm(await lenderA.withdraw(receiptA, 30_000_000n), "partial-lender-withdrawal");
  snapshot = await pool.snapshot();
  const remainingA = snapshot.receipts.find(receipt => receipt.id === receiptA.id)!;
  expect(remainingA.shares).toBe(30_000_000n);
  await confirm(await lenderA.withdraw(remainingA, remainingA.shares), "full-lender-withdrawal");
  await confirm(await loans.borrow(35_000_000n, collateral(60_000_000n)), "second-loan");
  loan = (await pool.snapshot()).loans[0];

  const lastObservation = (await oracle.current()).datum.lastObservationMs;
  await waitUntil(provider, Number(lastObservation) + native.deployment.maxStalenessMs + 1_000);
  expect((await oracle.read()).status).toBe("stale");
  await expect(loans.borrow(5_000_000n, collateral(60_000_000n))).rejects.toThrow();
  await expect(loans.adjustCollateral(loan, collateral(-1_000_000n))).rejects.toThrow();
  await expect(liquidation.liquidate(loan)).rejects.toThrow();
  await confirm(await loans.adjustCollateral(loan, collateral(10_000_000n)), "top-up-while-stale");
  loan = (await pool.snapshot()).loans[0];
  await confirm(await loans.repay(loan, 5_000_000n), "repay-while-stale");
  await warm();

  const move = await swapTestPool(input, fixture.deployment, "token", collateral(400_000_000n));
  await confirm(move.built, "sustained-price-decrease");
  loan = (await pool.snapshot()).loans[0];
  const eligible = async () => {
    const reading = await oracle.read();
    return reading.status === "live" && reading.twap !== null &&
      loan.collateral * reading.twap * 7_500n < loan.debt * PRICE_SCALE * 10_000n;
  };
  for (let attempt = 0; !await eligible() && attempt < 10; attempt++) await observe();
  expect(await eligible()).toBe(true);
  const reading = await oracle.read();
  const price = reading.twap!;
  const tip = BigInt(await chainTime(provider));
  function quote(reported: bigint): LendingSignedQuote {
    const value = { price: reported, observedAtMs: tip - 1_000n, expiresAtMs: tip + 60_000n };
    return { ...value, signature: sign(null, Buffer.from(lendingQuotePayload(pool.policyId, value), "hex"), reporter.privateKey).toString("hex") };
  }
  await expect(liquidation.liquidate(loan, quote(price * 6n / 10n))).rejects.toThrow();
  await expect(liquidation.liquidate(loan, { ...quote(price), signature: "00".repeat(64) })).rejects.toThrow();
  const collateralBefore = (await loans.walletBalances()).collateral;
  const liquidated = await liquidation.liquidate(loan, anchored ? quote(price) : undefined);
  const borrowerAddress = await borrower.getChangeAddress();
  expect(liquidated.outputs.some(output => output.address === borrowerAddress)).toBe(true);
  await confirm(liquidated, anchored ? "anchored-liquidation" : "native-liquidation");
  expect((await loans.walletBalances()).collateral).toBeGreaterThan(collateralBefore);
  expect((await pool.snapshot()).loans).toHaveLength(0);

  await confirm(await loans.borrow(20_000_000n, collateral(100_000_000n)), "third-loan");
  const crash = await swapTestPool(input, fixture.deployment, "token", collateral(2_000_000_000n));
  await confirm(crash.built, "underwater-price-decrease");
  loan = (await pool.snapshot()).loans[0];
  for (let attempt = 0; attempt < 10; attempt++) {
    await observe();
    const mark = (await oracle.read()).twap;
    if (mark !== null && loan.collateral * mark * 10_000n / (PRICE_SCALE * 10_500n) < loan.debt) break;
  }
  const underwater = await oracle.read();
  const recovery = loan.collateral * underwater.twap! * 10_000n / (PRICE_SCALE * 10_500n);
  expect(recovery).toBeLessThan(loan.debt);
  const before = (await pool.snapshot()).pool;
  await confirm(await liquidation.liquidate(loan), "resolve-bad-debt");
  snapshot = await pool.snapshot();
  expect(snapshot.loans).toHaveLength(0);
  expect(snapshot.pool.debt).toBe(0n);
  expect(snapshot.pool.cash).toBeLessThan(before.cash + loan.debt);
  expect(snapshot.pool.cash).toBeGreaterThan(before.cash);
  const receiptB = snapshot.receipts[0];
  await confirm(await lenderB.withdraw(receiptB, receiptB.shares), "remaining-lender-withdrawal");
  expect((await pool.snapshot()).pool).toMatchObject({ cash: 0n, debt: 0n, shares: 0n });
}, 900_000);
