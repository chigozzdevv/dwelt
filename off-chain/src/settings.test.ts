import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { expect, it } from "vitest";

import { decodeSettings, FIXTURE_PARAMS, protocolSettingsData, settingsRefFor } from "./settings.js";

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
