import {
  type BuiltTx,
  customNetwork,
  deserializeAddress,
  type IFetcher,
  type ISubmitter,
  networkConfig,
  type NetworkInput,
  slotToBeginUnixTime,
  type TxBuilder,
  type TxWallet,
  type UTxO,
  unixTimeToEnclosingSlot,
} from "@meshsdk/core";

export type ChainAccess = IFetcher & ISubmitter;
export type MarketInput = { provider: ChainAccess; network: NetworkInput; wallet?: TxWallet; signingClock?: () => number };
export type Signer = { key: string; address: string; wallet: TxWallet };
export type Validity = { from: number; until: number };

export function lovelace(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0");
}

export function hasAsset(utxo: UTxO, unit: string): boolean {
  return utxo.output.amount.some((asset) => asset.unit === unit && asset.quantity === "1");
}

export function outRef(utxo: UTxO): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}

export async function activeSigner(builder: TxBuilder, wallet?: TxWallet): Promise<Signer> {
  if (!wallet) throw new Error("Connect a wallet to build this transaction.");
  const { changeAddress: address } = await builder.readPayer(wallet);
  const { pubKeyHash: key } = deserializeAddress(address);
  if (!key) throw new Error("The wallet has no payment key at its change address.");
  return { key, address, wallet };
}

async function chainTip(provider: Pick<IFetcher, "get">): Promise<{ slot: number; time: number }> {
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time) * 1_000;
  if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(time) || time <= 0) {
    throw new Error("The indexer did not return valid timing for the latest block.");
  }
  return { slot, time };
}

export async function chainTime(provider: Pick<IFetcher, "get">): Promise<number> {
  return (await chainTip(provider)).time;
}

export async function resolveDevnetNetwork(provider: Pick<IFetcher, "get">): Promise<NetworkInput> {
  const genesis = await provider.get("genesis").catch(() => undefined);
  const slotLengthMs = Number(genesis?.slot_length ?? 1) * 1_000;
  const epochLength = Number(genesis?.epoch_length ?? 432_000);
  const magic = Number(genesis?.network_magic);
  const tip = await chainTip(provider);
  return customNetwork({
    name: "devnet",
    slotLengthMs,
    epochLength,
    magic: Number.isSafeInteger(magic) ? magic : undefined,
    systemStart: tip.time - tip.slot * slotLengthMs,
  });
}

export async function validityAtTip(
  input: Pick<MarketInput, "network" | "provider">,
  window: number | { signingMs: number; now: () => number },
  expiresAt = Number.MAX_SAFE_INTEGER,
  notBefore = 0,
): Promise<Validity> {
  const { slotConfig } = networkConfig(input.network);
  const tip = await chainTip(input.provider);
  if (!Number.isSafeInteger(notBefore)) throw new Error("Invalid transaction start time.");
  let from = slotToBeginUnixTime(tip.slot, slotConfig);
  if (from < notBefore) {
    const slot = unixTimeToEnclosingSlot(notBefore, slotConfig);
    from = slotToBeginUnixTime(slot, slotConfig);
    if (from < notBefore) from = slotToBeginUnixTime(slot + 1, slotConfig);
    if (from > Date.now()) throw new Error("The first eligible slot has not started.");
  }
  const signingStart = typeof window === "number" ? from : window.now();
  const deadline = signingStart + (typeof window === "number" ? window : window.signingMs);
  if (!Number.isSafeInteger(deadline)) throw new Error("Invalid transaction deadline.");
  const limit = Math.min(deadline, expiresAt);
  const until = slotToBeginUnixTime(unixTimeToEnclosingSlot(limit, slotConfig), slotConfig);
  if (until <= Math.max(from, signingStart)) throw new Error("There is no full slot left in the permitted validity window.");
  return { from, until };
}

export function lendingValidity(input: MarketInput, expiresAt?: number) {
  const signingMs = 90_000;
  const window = input.signingClock ? { signingMs, now: input.signingClock } : signingMs;
  return validityAtTip(input, window, expiresAt);
}

export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}
