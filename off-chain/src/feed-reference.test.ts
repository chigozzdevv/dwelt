import {
  type BuiltTx, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST, networkConfig, outputOf, pubKeyAddress, serializeAddressObj, slotToBeginUnixTime,
  toMeshUtxo, TxBuilder, type UTxO,
} from "@meshsdk/core";
import { expect, it } from "vitest";
import { hasBundledBlueprint } from "./blueprint.js";
import { type ChainAccess, lendingValidity, validityAtTip } from "./ledger.js";
import { buildFeedReference, DweltOracle, fixtureMarketConfig, registerNativeFeed } from "./oracle.js";
import { bootstrapFixture } from "./pool.js";
import { FIXTURE_PARAMS, launchSettings } from "./settings.js";

it("preserves the signing window between blocks without extending a price beyond expiry", async () => {
  const network = "preprod";
  const slot = 99_000_000;
  const block = slotToBeginUnixTime(slot, networkConfig(network).slotConfig);
  const provider = { get: async () => ({ slot, time: block / 1000 }) } as unknown as ChainAccess;
  const input = { network, provider, signingClock: () => block + 114_200 } as const;
  await expect(lendingValidity(input)).resolves.toEqual({ from: block, until: block + 204_000 });
  await expect(lendingValidity(input, block + 139_999)).resolves.toEqual({ from: block, until: block + 139_000 });
  await expect(lendingValidity(input, block + 114_100)).rejects.toThrow("no full slot");
  await expect(lendingValidity(input, block + 800)).rejects.toThrow("no full slot");
  await expect(lendingValidity({ network, provider })).resolves.toEqual({ from: block, until: block + 90_000 });
  await expect(validityAtTip(input, 90_000, undefined, block + 70_000)).resolves.toMatchObject({ from: block + 70_000 });
  await expect(validityAtTip(input, 15_000)).resolves.toEqual({ from: block, until: block + 15_000 });
});

it.runIf(hasBundledBlueprint())("evaluates the same native observation at lower cost using the keeper's exact script", async () => {
  const keeper = serializeAddressObj(pubKeyAddress("11".repeat(28)), 0);
  let slot = 99_000_000;
  let ledger: UTxO[] = [5_000_000n, 5_000_000_000n].map((lovelace, outputIndex) =>
    toMeshUtxo({ txHash: "22".repeat(32), outputIndex, address: keeper, value: { lovelace } }));
  const apply = (built: BuiltTx, slots = 30) => {
    ledger = ledger.filter(({ input }) => !built.inputs.some(({ txHash, outputIndex }) =>
      txHash === input.txHash && outputIndex === input.outputIndex)).concat(built.outputs.map(toMeshUtxo));
    slot += slots;
  };
  const fetchAddressUTxOs = async (address: string) => ledger.filter(({ output }) => output.address === address);
  const input = {
    network: "preprod" as const,
    wallet: { getChangeAddress: async () => keeper, getUtxos: () => fetchAddressUTxOs(keeper) },
    provider: {
      fetchAddressUTxOs,
      get: async () => ({ slot, time: slotToBeginUnixTime(slot, networkConfig("preprod").slotConfig) / 1_000 }),
      fetchProtocolParameters: async () => DEFAULT_PROTOCOL_PARAMETERS,
      fetchCostModels: async () => [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    } as unknown as ChainAccess,
  };
  const settings = await launchSettings({ ...input, params: FIXTURE_PARAMS });
  apply(settings.built);
  const pool = await bootstrapFixture(input, 1_000_000_000n, 1_000_000_000n);
  apply(pool.built);
  const { built, deployment } = await registerNativeFeed(input, {
    ...fixtureMarketConfig(), settings: settings.deployment, source: pool.source, poolAddress: pool.poolAddress,
    baseSymbol: "tDWLT", baseDecimals: 6,
  });
  apply(built);
  const oracle = new DweltOracle({ ...input, deployment });
  const publication = await buildFeedReference(input, deployment);
  const { reference } = publication;
  expect(outputOf(publication.built, "reference")).toMatchObject({
    ...reference, address: keeper, script: { type: "plutus", version: "V3", hash: oracle.policyId },
  });
  const restored = await new TxBuilder(input).restore(JSON.parse(JSON.stringify(publication.built.toJSON())));
  expect(restored.outputs.find(output => output.outputIndex === reference.outputIndex)).toMatchObject({
    ...reference, address: keeper, script: { type: "plutus", version: "V3", hash: oracle.policyId },
  });
  await expect(oracle.observe(undefined, undefined, reference)).rejects.toThrow(/missing from the keeper/);
  apply(publication.built);
  const otherWallet = { ...input.wallet, getChangeAddress: async () => serializeAddressObj(pubKeyAddress("33".repeat(28)), 0) };
  const foreign = new DweltOracle({ ...input, deployment, wallet: otherWallet });
  await expect(foreign.observe(undefined, undefined, reference)).rejects.toThrow(/missing from the keeper/);
  const attached = await oracle.observe();
  const reused = await oracle.observe(undefined, undefined, reference);
  expect(attached.inputs).not.toContainEqual(expect.objectContaining(reference));
  expect(reused.referenceInputs).toContainEqual(expect.objectContaining(reference));
  expect(reused.inputs).not.toContainEqual(expect.objectContaining(reference));
  expect(outputOf(reused, "feed").datum).toEqual(outputOf(attached, "feed").datum);
  expect(reused.tx.length).toBeLessThan(attached.tx.length);
  expect(reused.fee).toBeLessThan(attached.fee);
  apply(reused, 10);
  const eligible = reused.validity!.until! + FIXTURE_PARAMS.minGapMs;
  await expect(oracle.observe(undefined, undefined, reference)).rejects.toThrow(/eligible/);
  const early = await oracle.observe(undefined, undefined, reference, "eligible");
  expect(early.validity).toEqual({
    from: eligible, until: eligible + FIXTURE_PARAMS.maxWidthMs,
    invalidBefore: slot + 6, invalidHereafter: slot + 21,
  });
  expect(early.referenceInputs).toContainEqual(expect.objectContaining(reference));
  await expect(validityAtTip(input, 15_000, undefined, eligible + 1)).resolves.toEqual({
    from: eligible + 1_000, until: eligible + 16_000,
  });
  await expect(validityAtTip(input, 15_000, undefined, Date.now() + 60_000)).rejects.toThrow(/has not started/);
  const other = { ...deployment, settings: { ...deployment.settings, applyDelay: 1234 } };
  const wrong = await buildFeedReference(input, other);
  expect(wrong.built.inputs).not.toContainEqual(expect.objectContaining(reference));
  apply(wrong.built);
  await expect(oracle.observe(undefined, undefined, wrong.reference)).rejects.toThrow(/does not match/);
}, 30_000);
