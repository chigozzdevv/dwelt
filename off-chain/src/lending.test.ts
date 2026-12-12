import { type BuiltTx, core, guard, KoiosProvider, mConStr0, mConStr1, mConStr2, networkConfig, pubKeyAddress,
  serializeAddressObj, serializeData, slotToBeginUnixTime, TxBuilder, type Data, type UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { asBytes, asInt, decodeData, fieldsOf } from "./data.js";
import type { MarketInput } from "./ledger.js";
import { checkLendingDelivery } from "./lending-cli.js";
import {
  collateralValue, DweltLending, type LendingDeployment, lendingQuotePayload, LENDING_RISK, maximumDebt,
  parseLendingDeployment, quoteBorrow, quoteLiquidation, quoteSupply, quoteWithdrawal,
} from "./lending.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";

const key = "ab".repeat(28);
const seed = { txHash: "b1".repeat(32), outputIndex: 0 };
const collateral = { policyId: "cd".repeat(28), tokenName: "4d494e" };
const feed = {
  network: "preprod", feedVersion: "native" as const, feedName: "ef".repeat(28),
  poolAddress: "addr_test_feed_source", baseSymbol: "tMIN", baseDecimals: 0, quoteDecimals: 6,
  settings: { seedUtxo: seed, authKeyHash: key, applyDelay: 3_600_000 },
  source: { poolScriptHash: key, authPolicy: key, authName: "4d5350", lpName: null, base: collateral, quote: ADA },
  windowMs: 1_800_000, maxStalenessMs: 360_000, warmup: 5,
};
const deployment = { kind: "lending" as const, network: "preprod", seed, feed };
const usdm = { policyId: "11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214", tokenName: "0014df10745553444d" };
const usdmDeployment = {
  ...deployment, seed: { txHash: "b2".repeat(32), outputIndex: 0 },
  feed: { ...feed, feedName: "ea".repeat(28), baseSymbol: "tUSDM", baseDecimals: 6, source: { ...feed.source, base: usdm } },
};

describe("lending keeper delivery", () => {
  const txHash = "42".repeat(32);
  const market = { address: "test-lending-address", poolUnit: "ab".repeat(28) + "504f4f4c" };
  const pool: UTxO = { input: { txHash, outputIndex: 1 }, output: { address: market.address,
    amount: [{ unit: market.poolUnit, quantity: "1" }] } };

  function indexer() {
    return {
      get: vi.fn().mockResolvedValue({ slot: 100, time: 200 }),
      fetchTxInfo: vi.fn().mockResolvedValue({ hash: txHash, validContract: true }),
      fetchUTxOs: vi.fn().mockResolvedValue([pool]),
    };
  }

  it("confirms the signed hash from historical outputs without waiting for the latest pool UTxO", async () => {
    const provider = indexer();
    const check = vi.fn().mockResolvedValue({ state: "confirmed" });
    const canSubmit = vi.fn();
    await expect(checkLendingDelivery(provider, market, { txHash, check, reference: undefined }, canSubmit))
      .resolves.toEqual({ state: "confirmed" });
    expect(provider.fetchUTxOs).toHaveBeenCalledWith(txHash);
    expect(check).toHaveBeenCalledWith(200_000, txHash);
    expect(canSubmit).not.toHaveBeenCalled();
  });

  it("keeps the same pending delivery and suppresses resubmission while the feed is paused or stale", async () => {
    const provider = indexer();
    provider.fetchTxInfo.mockRejectedValue(JSON.stringify(JSON.stringify({ status: 404 })));
    const check = vi.fn().mockResolvedValue({ state: "pending" });
    await checkLendingDelivery(provider, market, { txHash, check, reference: undefined }, async () => false);
    expect(check).toHaveBeenCalledWith(200_000, undefined, Infinity);
    expect(provider.fetchUTxOs).not.toHaveBeenCalled();
  });

  it("preserves pending state when the archive is unavailable or omits the expected successor", async () => {
    const provider = indexer();
    const check = vi.fn();
    const delivery = { txHash, check, reference: undefined };
    provider.fetchTxInfo.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(checkLendingDelivery(provider, market, delivery, async () => true)).rejects.toThrow("provider unavailable");
    provider.fetchUTxOs.mockResolvedValueOnce([]);
    await expect(checkLendingDelivery(provider, market, delivery, async () => true)).rejects.toThrow("expected pool output");
    expect(check).not.toHaveBeenCalled();
  });

  it("recognizes a confirmed phase-two failure without reporting a successful pool transition", async () => {
    const provider = indexer();
    provider.fetchTxInfo.mockResolvedValueOnce({ hash: txHash, validContract: false });
    const check = vi.fn();
    await expect(checkLendingDelivery(provider, market, { txHash, check, reference: undefined }, async () => true))
      .resolves.toEqual({ state: "failed" });
    expect(provider.fetchUTxOs).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });
});

it("pins the native collateral/ADA identity and rejects cross-network or incompatible deployments", () => {
  expect(parseLendingDeployment(deployment)).toEqual(deployment);
  expect(() => parseLendingDeployment({ ...deployment, network: "mainnet" })).toThrow(/recorded network/);
  expect(() => parseLendingDeployment({ ...deployment, reporterKey: key })).toThrow(/recorded network/);
  expect(() => parseLendingDeployment({ ...deployment, feed: { ...feed, source: { ...feed.source, quote: collateral } } }))
    .toThrow(/collateral\/ADA/);
  expect(() => parseLendingDeployment({ ...deployment, feed: { ...feed, source: { ...feed.source, base: ADA } } }))
    .toThrow(/collateral\/ADA/);
});

it("prices deposits and redemptions at the shared book value with floor rounding", () => {
  expect(quoteSupply({ cash: 0n, debt: 0n, shares: 0n }, 5n)).toBe(5n);
  const afterFee = { cash: 67n, debt: 34n, shares: 100n };
  expect(quoteSupply(afterFee, 51n)).toBe(50n);
  expect(quoteWithdrawal(afterFee, 50n)).toBe(50n);
  expect(quoteWithdrawal(afterFee, 100n)).toBe(101n);
  const afterWriteOff = { cash: 0n, debt: 0n, shares: 100n };
  expect(quoteSupply(afterWriteOff, 50n)).toBe(0n);
  expect(quoteWithdrawal(afterWriteOff, 100n)).toBe(0n);
});

it("charges rounded origination fees and computes collateral limits before flooring", () => {
  expect(quoteBorrow(1n)).toEqual({ fee: 1n, received: 0n });
  expect(quoteBorrow(200n)).toEqual({ fee: 1n, received: 199n });
  expect(quoteBorrow(201n)).toEqual({ fee: 2n, received: 199n });
  const price = PRICE_SCALE * 19n / 10n;
  expect(collateralValue(1n, price)).toBe(1n);
  expect(maximumDebt(1n, price)).toBe(1n);
  expect(maximumDebt(100n, PRICE_SCALE)).toBe(60n);
});

it("liquidates at the exact threshold, rounds seized collateral up and caps bad-debt recovery", () => {
  expect(quoteLiquidation({ collateral: 100n, debt: 74n }, PRICE_SCALE).eligible).toBe(false);
  expect(quoteLiquidation({ collateral: 100n, debt: 75n }, PRICE_SCALE)).toEqual({
    eligible: true, recovery: 75n, writeOff: 0n, seized: 79n, returned: 21n,
  });
  expect(quoteLiquidation({ collateral: 100n, debt: 120n }, PRICE_SCALE)).toEqual({
    eligible: true, recovery: 95n, writeOff: 25n, seized: 100n, returned: 0n,
  });
  expect(quoteLiquidation({ collateral: 1n, debt: 120n }, 1n)).toEqual({
    eligible: true, recovery: 0n, writeOff: 120n, seized: 1n, returned: 0n,
  });
});

it("binds a signed quote to the applied market and original observation interval", () => {
  const quote = { price: PRICE_SCALE, observedAtMs: 10n, expiresAtMs: 90n };
  const payload = lendingQuotePayload(key, quote);
  const [domain, policy, ...values] = fieldsOf(decodeData(payload), 0, 5);
  expect(asBytes(domain)).toBe(Buffer.from("dwelt/lending/v1").toString("hex"));
  expect(asBytes(policy)).toBe(key);
  expect(values.map(asInt)).toEqual([quote.price, quote.observedAtMs, quote.expiresAtMs]);
  expect(lendingQuotePayload(collateral.policyId, quote)).not.toBe(payload);
  expect(lendingQuotePayload(key, { ...quote, expiresAtMs: 91n })).not.toBe(payload);
});

describe.skipIf(!hasBundledBlueprint())("authenticated lending state", () => {
  function stateMarket(input: Partial<MarketInput> & { deployment?: LendingDeployment } = {}) {
    const outputs: UTxO[] = [];
    const fetchAddressUTxOs = vi.fn(async (_address: string, unit?: string) =>
      outputs.filter(utxo => !unit || utxo.output.amount.some(asset => asset.unit === unit)));
    const market = new DweltLending({
      deployment, network: "preprod", ...input,
      provider: Object.assign(input.provider ?? {}, { fetchAddressUTxOs }) as MarketInput["provider"],
    });
    function state(index: number, datum: Data, ada: bigint, tokens: Record<string, bigint>): UTxO {
      return {
        input: { txHash: market.deployment.seed.txHash, outputIndex: index },
        output: { address: market.address, plutusData: serializeData(datum, "Mesh"),
          amount: Object.entries({ lovelace: ada, ...tokens }).map(([unit, quantity]) => ({ unit, quantity: quantity.toString() })) },
      };
    }
    const receiptUnit = market.policyId + "520000000000000000";
    const loanUnit = market.policyId + "4c0000000000000001";
    const pool = state(0, mConStr0([60n, 40n, 99n, 2n]), LENDING_RISK.poolBuffer + 60n, { [market.poolUnit]: 1n });
    const receipt = state(1, mConStr1([0n, key, 99n]), LENDING_RISK.receiptRent, { [receiptUnit]: 1n });
    const loan = state(2, mConStr2([1n, key, 80n, 40n]), LENDING_RISK.loanRent, {
      [loanUnit]: 1n, [market.collateralUnit]: 80n,
    });
    return { market, outputs, pool, receipt, loan, state, fetchAddressUTxOs };
  }

  it("borrows against all six tUSDM decimal places and rejects one lovelace over the limit", async () => {
    const address = serializeAddressObj(pubKeyAddress(key), 0);
    const wallet = { getChangeAddress: async () => address, getUtxos: async () => [] };
    const slot = 100_000_000;
    const time = slotToBeginUnixTime(slot, networkConfig("preprod").slotConfig);
    const { market, outputs, state } = stateMarket({ deployment: usdmDeployment, wallet, provider: {
      get: async () => ({ slot, time: time / 1_000 }),
      fetchProtocolParameters: async () => ({ coinsPerUtxoSize: 4_310 }),
    } as unknown as MarketInput["provider"] });
    const { feed } = usdmDeployment;
    const price = 5n * PRICE_SCALE / 2n;
    const window = BigInt(feed.windowMs);
    const datum = (base: typeof usdm) => mConStr0([
      assetData(base), assetData(ADA), price, time, time + 1_000, feed.warmup, price * window,
      price, 100_000_000_000n, [mConStr0([BigInt(time) - window, 0n])],
    ]);
    const mark = state(3, datum(collateral), 3_000_000n, { [market.oracle.policyId + feed.feedName]: 1n });
    mark.output.address = market.oracle.address;
    const cash = 20_000_000n;
    outputs.push(mark, state(0, mConStr0([cash, 0n, cash, 1n]), cash + LENDING_RISK.poolBuffer, { [market.poolUnit]: 1n }));
    const atoms = 12n * 10n ** BigInt(feed.baseDecimals) + 345_678n;
    expect(collateralValue(atoms, price)).toBe(30_864_195n);
    expect(maximumDebt(atoms, price)).toBe(18_518_517n);
    const build = vi.spyOn(TxBuilder.prototype, "build").mockResolvedValue({} as BuiltTx);
    try {
      await expect(market.borrow(18_518_517n, atoms)).rejects.toThrow(/pair differs/);
      mark.output.plutusData = serializeData(datum(usdm), "Mesh");
      await expect(market.borrow(18_518_518n, atoms)).rejects.toThrow(/60%/);
      await market.borrow(18_518_517n, atoms);
      expect(build).toHaveBeenCalledTimes(1);
      expect(build).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ label: "loan", output: expect.objectContaining({
          address: market.address,
          amount: { coin: "2000000", multiasset: {
            [usdm.policyId]: { [usdm.tokenName]: "12345678" }, [market.policyId]: { "4c0000000000000001": "1" },
          } },
        }) }),
        expect.objectContaining({ kind: "output", output: expect.objectContaining({
          address, amount: expect.objectContaining({ coin: "18425924" }),
        }) }),
      ]), { payer: wallet });
    } finally {
      build.mockRestore();
    }
  });

  it("keeps tMIN and tUSDM loans and receipts separate even when their IDs and owners match", async () => {
    const min = stateMarket();
    const stable = stateMarket({ deployment: usdmDeployment });
    expect(stable.market.oracle.policyId).not.toBe(min.market.oracle.policyId);
    expect(stable.market.poolUnit).not.toBe(min.market.poolUnit);
    expect(stable.market.address).not.toBe(min.market.address);
    min.outputs.push(min.pool, min.receipt, min.loan);
    stable.outputs.push(...min.outputs, stable.pool, stable.receipt, stable.loan);
    const { receipts: [receipt], loans: [loan] } = await min.market.snapshot();
    const snapshot = await stable.market.snapshot();
    expect(snapshot.loans.map(record => record.utxo)).toEqual([stable.loan]);
    expect(snapshot.receipts.map(record => record.utxo)).toEqual([stable.receipt]);
    stable.fetchAddressUTxOs.mockClear();
    await expect(stable.market.withdraw(receipt, 1n)).rejects.toThrow(/selected lending market/);
    await expect(stable.market.repay(loan, 1n)).rejects.toThrow(/selected lending market/);
    await expect(stable.market.adjustCollateral(loan, 1n)).rejects.toThrow(/selected lending market/);
    await expect(stable.market.liquidate(loan)).rejects.toThrow(/selected lending market/);
    await expect(stable.market.repay({ ...snapshot.loans[0], id: 2n }, 1n)).rejects.toThrow(/selected lending market/);
    expect(stable.fetchAddressUTxOs).not.toHaveBeenCalled();
  });

  it("reads authenticated receipts and loans and ignores unrelated inline outputs", async () => {
    const { market, outputs, pool, receipt, loan, state } = stateMarket();
    outputs.push(pool, receipt, loan, state(3, mConStr2([1n, key, 90n, 45n]), LENDING_RISK.loanRent, {}));
    expect(await market.snapshot()).toEqual({
      pool: { utxo: pool, cash: 60n, debt: 40n, shares: 99n, nextId: 2n },
      receipts: [{ utxo: receipt, id: 0n, lender: key, shares: 99n }],
      loans: [{ utxo: loan, id: 1n, borrower: key, collateral: 80n, debt: 40n }],
    });
  });

  it("rejects inconsistent indexer snapshots without treating loans or shares as zero", async () => {
    const { market, outputs, pool, receipt, loan } = stateMarket();
    outputs.push(pool, receipt);
    await expect(market.snapshot()).rejects.toThrow(/consistent lending snapshot/);
    const damagedLoan = { ...loan, output: { ...loan.output, amount: loan.output.amount.slice(0, 2) } };
    outputs.push(damagedLoan);
    await expect(market.snapshot()).rejects.toThrow(/consistent lending snapshot/);
    outputs.push(loan);
    await expect(market.snapshot()).resolves.toMatchObject({ pool: { debt: 40n } });
    outputs.push(pool);
    await expect(market.findPool()).rejects.toThrow(/one authenticated lending pool/);
  });

  it.each(["blockfrost", "koios"])("returns worthless receipt rent to the wallet address recorded by %s", async (kind) => {
    const senderKey = "ac".repeat(28);
    const stakeKey = "ad".repeat(28);
    const lenderAddress = serializeAddressObj(pubKeyAddress(key, stakeKey), 0);
    const senderAddress = serializeAddressObj(pubKeyAddress(senderKey), 0);
    const wrongNetwork = serializeAddressObj(pubKeyAddress(key, stakeKey), 1);
    const first = "ba".repeat(32);
    const get = vi.fn(async (path: string) => {
      if (path === "blocks/latest") return { slot: 100_000, time: 1_800_000_000 };
      if (path === `txs/${seed.txHash}/utxos`) return { inputs: [{ address: senderAddress }] };
      if (path === `txs/${first}/utxos`) return { outputs: [{ address: wrongNetwork }], inputs: [{ address: lenderAddress }] };
      if (path.startsWith("assets/")) return [{ tx_hash: first }];
      throw new Error("Unexpected chain query.");
    });
    const post = vi.fn(async (_path: string, request: { _tx_hashes: string[] }) => {
      const [tx_hash] = request._tx_hashes;
      return [{ tx_hash, outputs: [{ payment_addr: { bech32: wrongNetwork } }],
        inputs: [{ payment_addr: { bech32: tx_hash === first ? lenderAddress : senderAddress } }] }];
    });
    const wallet = { getChangeAddress: async () => senderAddress, getUtxos: async () => [] };
    const provider = Object.assign(kind === "koios" ? new KoiosProvider("preprod") : {}, {
      get, fetchProtocolParameters: async () => ({ coinsPerUtxoSize: 4_310 }),
      ...(kind === "koios" && { post }),
    }) as unknown as MarketInput["provider"];
    const { market, outputs, receipt, state } = stateMarket({ wallet, provider });
    outputs.push(state(0, mConStr0([0n, 0n, 99n, 1n]), LENDING_RISK.poolBuffer, { [market.poolUnit]: 1n }), receipt);
    const build = vi.spyOn(TxBuilder.prototype, "build").mockResolvedValue({} as BuiltTx);
    try {
      await expect(market.withdraw(0n, 98n)).rejects.toThrow(/Only this receipt/);
      await market.withdraw(0n, 99n);
      if (kind === "koios") expect(post).toHaveBeenCalledWith("tx_info", { _tx_hashes: [first], _inputs: true });
      else expect(get).toHaveBeenCalledWith(`txs/${first}/utxos`);
      expect(build).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ kind: "validity" }),
        expect.objectContaining({ kind: "output", output: expect.objectContaining({
          address: lenderAddress, amount: expect.objectContaining({ coin: "2000000" }),
        }) }),
      ]), { payer: wallet });
    } finally {
      build.mockRestore();
    }
  });

  it("uses the original owner key for lending actions after the wallet changes its payment address", async () => {
    const changeKey = "ac".repeat(28);
    const changeAddress = serializeAddressObj(pubKeyAddress(changeKey), 0);
    const originalAddress = serializeAddressObj(pubKeyAddress(key), 0);
    const wallet = {
      getChangeAddress: async () => changeAddress, getUtxos: async () => [],
      getUsedAddresses: async () => [core.Address.fromBech32(originalAddress).toBytes()],
      getUnusedAddresses: async () => [changeAddress],
    };
    const { market, outputs, pool, receipt, loan } = stateMarket({ wallet, provider: {
      get: async () => ({ slot: 100_000, time: 1_800_000_000 }),
      fetchProtocolParameters: async () => ({ coinsPerUtxoSize: 4_310 }),
    } as unknown as MarketInput["provider"] });
    outputs.push(pool, receipt, loan);
    const build = vi.spyOn(TxBuilder.prototype, "build").mockResolvedValue({} as BuiltTx);
    try {
      expect(await market.walletBalances()).toMatchObject({ key: changeKey, keys: [changeKey, key] });
      const snapshot = await market.snapshot();
      await market.withdraw(snapshot.receipts[0], 5n);
      await market.repay(snapshot.loans[0], 5n);
      await market.adjustCollateral(1n, 5n);
      for (const call of build.mock.calls) {
        expect(call).toEqual([expect.arrayContaining([guard.pubKey({ keyHash: key })]), { payer: wallet }]);
      }
      expect(build).toHaveBeenCalledTimes(3);
    } finally {
      build.mockRestore();
    }
  });
});
