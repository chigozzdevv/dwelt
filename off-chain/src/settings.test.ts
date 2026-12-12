import {
  type BuiltTx, core, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST, mConStr0, pubKeyAddress, serializeAddressObj, serializeData, toMeshUtxo,
} from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { expect, it } from "vitest";

import type { ChainAccess } from "./ledger.js";
import { decodeSettings, FIXTURE_PARAMS, launchSettings, ProtocolSettings, protocolSettingsData, settingsRefFor } from "./settings.js";

it("binds the Settings NFT to its deployment seed", () => {
  const seedUtxo = { txHash: "00".repeat(32), outputIndex: 0 };
  const deployment = { seedUtxo, authKeyHash: "00".repeat(28), applyDelay: 0 };
  const ref = settingsRefFor(deployment, 0);
  expect(ref.policyId).toMatch(/^[a-f0-9]{56}$/);
  expect(ref.address).toMatch(/^addr_test/);
  const second = settingsRefFor({ ...deployment, seedUtxo: { ...seedUtxo, outputIndex: 1 } }, 0);
  expect(second.policyId).not.toEqual(ref.policyId);
});

it("round-trips Dwelt parameters and a pending pause through the typed Settings datum", () => {
  const pending = { ...FIXTURE_PARAMS, paused: true };
  const raw = {
    current: protocolSettingsData(FIXTURE_PARAMS), next: protocolSettingsData(pending), nextApply: 1_700_000_000_000,
  };
  const cbor = serializeData(settingsDatumToData(raw), "Mesh");
  expect(decodeSettings(cbor)).toEqual({ params: FIXTURE_PARAMS, datum: raw });
});

it("rejects malformed or out-of-range Settings data", () => {
  const cbor = serializeData(settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }), "Mesh");
  expect(() => decodeSettings(cbor)).toThrow(/Plutus constructor/);
  expect(() => protocolSettingsData({ ...FIXTURE_PARAMS, maxCheckpoints: 37 })).toThrow(/permitted range/);
});

it("preserves a keeper's reference output through Settings launch, proposal and application", async () => {
  const keyHash = "ab".repeat(28);
  const address = serializeAddressObj(pubKeyAddress(keyHash), 0);
  const txHash = "cd".repeat(32);
  let ledger = [25_000_000n, 50_000_000n, 10_000_000n].map((lovelace, outputIndex) =>
    toMeshUtxo({ txHash, outputIndex, address, value: { lovelace } }));
  const reference = ledger[0];
  reference.output.scriptRef = core.toScriptRef({ type: "sig", keyHash }).toCbor().toString();
  const accept = (built: BuiltTx) => {
    const spent = [...built.inputs, ...(built.collateral?.inputs ?? [])];
    expect(spent).not.toContainEqual(expect.objectContaining(reference.input));
    ledger = ledger.filter(({ input }) => !built.inputs.some((row) =>
      row.txHash === input.txHash && row.outputIndex === input.outputIndex)).concat(built.outputs.map(toMeshUtxo));
  };
  let time = 1_750_000_000;
  const fetchAddressUTxOs = async (owner: string) => ledger.filter(({ output }) => output.address === owner);
  const input = {
    network: "preprod" as const,
    wallet: { getChangeAddress: async () => address, getUtxos: () => fetchAddressUTxOs(address) },
    provider: {
      fetchAddressUTxOs, get: async () => ({ slot: 1, time }),
      fetchProtocolParameters: async () => DEFAULT_PROTOCOL_PARAMETERS,
      fetchCostModels: async () => [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    } as unknown as ChainAccess,
  };
  const { built, deployment } = await launchSettings({ ...input, params: FIXTURE_PARAMS });
  expect(deployment.seedUtxo).toEqual({ txHash, outputIndex: 1 });
  accept(built);
  const settings = new ProtocolSettings({ ...input, deployment });
  const proposal = await settings.propose({ ...FIXTURE_PARAMS, paused: true });
  accept(proposal.built);
  time = Math.ceil(proposal.applyAfter / 1_000) + 1;
  accept(await settings.apply());
  expect((await settings.read()).params.paused).toBe(true);
  ledger = [reference];
  await expect(launchSettings({ ...input, params: FIXTURE_PARAMS })).rejects.toThrow(/funded key wallet/);
});
