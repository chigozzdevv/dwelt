import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type Utxo,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { asInt, constructorOf, decodeData, fieldsOf } from "./data.js";
import { chainTime, hasAsset, type MarketInput } from "./ledger.js";

export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  authKeyHash: string;
  applyDelay: number;
};

export type SettingsRef = { policyId: string; tokenName: string; address: string };

export type DweltParams = {
  paused: boolean;
  minGapMs: number;
  maxWidthMs: number;
  maxMoveBpsPerMin: number;
  minDepth: number;
  checkpointEveryMs: number;
  maxCheckpoints: number;
  warmup: number;
};

export const DEFAULT_PARAMS: DweltParams = {
  paused: false,
  minGapMs: 120_000,
  maxWidthMs: 120_000,
  maxMoveBpsPerMin: 50,
  minDepth: 50_000_000_000,
  checkpointEveryMs: 300_000,
  maxCheckpoints: 36,
  warmup: 5,
};

export const FIXTURE_PARAMS: DweltParams = {
  paused: false,
  minGapMs: 1_000,
  maxWidthMs: 15_000,
  maxMoveBpsPerMin: 10_000,
  minDepth: 100_000_000,
  checkpointEveryMs: 5_000,
  maxCheckpoints: 12,
  warmup: 2,
};

function settingsScript(deployment: SettingsDeployment) {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return settingsTypedScript({
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
}

export function settingsRefFor(deployment: SettingsDeployment, networkId: number): SettingsRef {
  const script = settingsScript(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

export function protocolSettingsData(params: DweltParams): Data {
  const { minGapMs, maxWidthMs, maxMoveBpsPerMin, minDepth, checkpointEveryMs, maxCheckpoints, warmup } = params;
  for (const [value, min, max] of [
    [minGapMs, 1, 3_600_000], [maxWidthMs, 1, 3_600_000], [maxMoveBpsPerMin, 1, 10_000],
    [minDepth, 1, Number.MAX_SAFE_INTEGER], [checkpointEveryMs, 1, 43_200_000],
    [maxCheckpoints, 2, 36], [warmup, 1, 36],
  ]) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error("Dwelt Settings parameters are outside the permitted range.");
    }
  }
  return mConStr0([mConStr0([
    params.paused ? mConStr1([]) : mConStr0([]), minGapMs, maxWidthMs,
    maxMoveBpsPerMin, minDepth, checkpointEveryMs, maxCheckpoints, warmup,
  ])]);
}

function decodeParams(data: Parameters<typeof fieldsOf>[0]): DweltParams {
  const [record] = fieldsOf(data, 0, 1);
  const [flag, ...params] = fieldsOf(record, 0, 8);
  const paused = constructorOf(flag);
  if ((paused !== 0 && paused !== 1) || flag.fields?.length !== 0) {
    throw new Error("The Dwelt Settings pause flag is invalid.");
  }
  const [minGapMs, maxWidthMs, maxMoveBpsPerMin, minDepth, checkpointEveryMs, maxCheckpoints, warmup] =
    params.map((value) => Number(asInt(value)));
  const result = {
    paused: paused === 1, minGapMs, maxWidthMs, maxMoveBpsPerMin,
    minDepth, checkpointEveryMs, maxCheckpoints, warmup,
  };
  protocolSettingsData(result);
  return result;
}

export function decodeSettings(cbor: string): { params: DweltParams; datum: SettingsDatum } {
  const [value, next, nextApply] = fieldsOf(decodeData(cbor), 0, 3);
  const params = decodeParams(value);
  const hasPending = constructorOf(next) === 0;
  const proposed = hasPending ? decodeParams(fieldsOf(next, 0, 1)[0]) : null;
  const applyAt = hasPending ? Number(asInt(fieldsOf(nextApply, 0, 1)[0])) : null;
  if (!hasPending) {
    fieldsOf(next, 1, 0);
    fieldsOf(nextApply, 1, 0);
  } else if (applyAt === null || !Number.isSafeInteger(applyAt) || applyAt <= 0) {
    throw new Error("The pending Settings proposal has an invalid time.");
  }
  return {
    params,
    datum: {
      current: protocolSettingsData(params),
      next: proposed === null ? null : protocolSettingsData(proposed),
      nextApply: applyAt,
    },
  };
}

async function findSettings(fetcher: IFetcher, ref: SettingsRef): Promise<UTxO> {
  const unit = ref.policyId + ref.tokenName;
  const utxo = (await fetcher.fetchAddressUTxOs(ref.address, unit)).find((candidate) =>
    candidate.output.address === ref.address && !!candidate.output.plutusData &&
    candidate.output.amount.length === 2 && hasAsset(candidate, unit),
  );
  if (!utxo) throw new Error(`The Settings NFT is missing at ${ref.address}.`);
  return utxo;
}

export async function readSettings(provider: IFetcher, ref: SettingsRef) {
  const utxo = await findSettings(provider, ref);
  return { utxo, ...decodeSettings(utxo.output.plutusData!) };
}

const canSelect = (utxo: Utxo) => !utxo.script;

export async function launchSettings(
  input: MarketInput & { wallet: TxWallet; params: DweltParams; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ provider: input.provider, network: input.network });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos.find(canSelect);
  const { pubKeyHash: authKeyHash } = deserializeAddress(changeAddress);
  const applyDelay = input.applyDelay ?? 0;
  if (!seed || !authKeyHash) throw new Error("Settings launch needs a funded key wallet.");
  if (!Number.isSafeInteger(applyDelay) || applyDelay < 0) throw new Error("Invalid Settings apply delay.");
  const deployment = { seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex }, authKeyHash, applyDelay };
  const built = await builder.build(launchParts({
    script: settingsScript(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: protocolSettingsData(input.params), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId,
    minUtxoLovelace: 3_000_000n,
  }), { payer: input.wallet, canSelect });
  return { built, deployment };
}

export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly builder: TxBuilder;

  constructor(private readonly input: MarketInput & { wallet: TxWallet; deployment: SettingsDeployment }) {
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder(input);
  }

  read() {
    return readSettings(this.input.provider, this.ref);
  }

  async propose(params: DweltParams, ttlMs = 180_000): Promise<{ built: BuiltTx; applyAfter: number }> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid Settings proposal window.");
    const { provider, deployment, wallet } = this.input;
    const { utxo, datum } = await this.read();
    const timing = { validFrom: await chainTime(provider), applyDelay: deployment.applyDelay, ttlMs };
    const built = await this.builder.build(proposeParts({
      ...timing, script: settingsScript(deployment), settingsUtxo: utxo, datum,
      newValue: protocolSettingsData(params), proposeAuth: { kind: "key", hash: deployment.authKeyHash },
    }), { payer: wallet, canSelect });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  async apply(): Promise<BuiltTx> {
    const { provider, deployment, wallet } = this.input;
    const { utxo, datum } = await this.read();
    return this.builder.build(applyParts({
      script: settingsScript(deployment), settingsUtxo: utxo, datum,
      validFrom: await chainTime(provider), applyAuth: { kind: "key", hash: deployment.authKeyHash },
    }), { payer: wallet, canSelect });
  }
}
