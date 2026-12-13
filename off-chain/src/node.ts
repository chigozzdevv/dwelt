import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import { Agent } from "node:https";
import type { LookupFunction } from "node:net";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  type BuiltTx,
  MeshWallet,
  type NetworkInput,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";

import { KoiosPreprodProvider } from "./koios-provider.js";
import { chainTime, resolveDevnetNetwork, signAndSubmit } from "./ledger.js";
import type { MarketDeployment } from "./oracle.js";

export * from "./native-history.js";

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosPreprodProvider;

type PublicProvider = { kind: "blockfrost"; url: string; projectId?: string };
type KoiosConfig = { kind: "koios"; token?: string };
export type ProviderConfig = { kind: "yaci"; url: string; adminUrl?: string } | PublicProvider | KoiosConfig;

export function publicProvider(network: Network, env: NodeJS.ProcessEnv): PublicProvider | undefined {
  const projectId = env.BLOCKFROST_PROJECT_ID?.trim();
  const key = env.DEMETER_API_KEY?.trim();
  if (projectId && (!key || network !== "preprod" || env.CARDANO_PROVIDER?.trim() === "blockfrost")) {
    if (!projectId.startsWith(network) || projectId.length === network.length) {
      throw new RangeError(`BLOCKFROST_PROJECT_ID must be a ${network} project ID for the selected CARDANO_NETWORK.`);
    }
    return { kind: "blockfrost", url: `https://cardano-${network}.blockfrost.io/api/v0`, projectId };
  }
  if (!key) return undefined;
  if (!/^[a-z0-9_-]+$/i.test(key)) throw new RangeError("DEMETER_API_KEY must contain only the port key.");
  return { kind: "blockfrost", url: `https://${key}.cardano-${network}.blockfrost-m1.dmtr.host/api/v0` };
}

export function providerName(config: ProviderConfig) {
  return config.kind === "blockfrost" && !config.projectId ? "demeter" : config.kind;
}

export function providerError(error: unknown, env = process.env): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const raw of [env.DEMETER_API_KEY, env.BLOCKFROST_PROJECT_ID, env.KOIOS_API_TOKEN, env.MNEMONIC, env.DEVNET_MNEMONIC]) {
    const key = raw?.trim();
    if (key) message = message.replaceAll(key, "[redacted]").replaceAll(key.toLowerCase(), "[redacted]");
  }
  return message;
}

export type DweltEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: DweltEnv }
  | { ok: false; missing: string[] };

export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
  requireWallet = true,
  defaultNetwork: Network = "preview",
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK?.trim() || defaultNetwork) as Network;
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const mnemonicRaw = (indexerUrl && process.env.DEVNET_MNEMONIC?.trim()) || process.env.MNEMONIC || "";

  const missing: string[] = [];
  const knownNetwork = Object.hasOwn(NETWORK_IDS, network);
  if (!knownNetwork)
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig | undefined;
  if (indexerUrl) {
    const adminUrl = process.env.YACI_ADMIN_URL?.trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (knownNetwork) {
    try {
      const selected = process.env.CARDANO_PROVIDER?.trim();
      if (selected === "koios" && network !== "preprod") throw new RangeError("Koios access requires CARDANO_NETWORK=preprod.");
      if (selected !== "koios") provider = publicProvider(network, process.env);
      if (selected === "koios" || (!provider && !selected && !requireWallet && network === "preprod")) {
        provider = { kind: "koios", token: process.env.KOIOS_API_TOKEN?.trim() || undefined };
      }
      if (!provider) missing.push("BLOCKFROST_PROJECT_ID or DEMETER_API_KEY (or run a local devnet)");
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      missing.push(error.message);
    }
  }

  if (requireWallet && !mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (!provider || missing.length) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: provider.kind === "yaci" ? 0 : NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

export function providerLookup(resolve = lookup): LookupFunction {
  let recent: { host: string; family: LookupOptions["family"]; addresses: LookupAddress[]; until: number } | undefined;
  return (host, options, done) => {
    resolve(host, { ...options, all: true }, (error, addresses) => {
      if (error) {
        if (!recent || recent.host !== host || recent.family !== options.family || recent.until <= Date.now() ||
            (error.code !== "ENOTFOUND" && error.code !== "EAI_AGAIN")) return done(error, "");
        addresses = recent.addresses;
      } else if (addresses.length) {
        recent = { host, family: options.family, addresses, until: Date.now() + 60_000 };
      }
      if (!addresses.length) return done(Object.assign(new Error("No provider address"), { code: "ENOTFOUND" }), "");
      if (options.all) done(null, addresses);
      else done(null, addresses[0].address, addresses[0].family);
    });
  };
}

const readAgent = new Agent({
  keepAlive: true, timeout: 30_000, maxFreeSockets: 8, rejectUnauthorized: true, lookup: providerLookup(),
});

class BlockfrostReader extends BlockfrostProvider {
  // Mesh's address reader returns [] on transport errors, hiding failures from the backup provider.
  override async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const path = `addresses/${address}/utxos` + (asset ? "/" + asset : "");
    const outputs: UTxO[] = [];
    for (let page = 1; ; page++) {
      const rows = await this.get(`${path}?count=100&page=${page}`);
      if (!Array.isArray(rows)) throw new Error("Invalid Blockfrost address response.");
      outputs.push(...await Promise.all(rows.map(row => this["toUTxO"](row, row.tx_hash))));
      if (rows.length < 100) return outputs;
    }
  }
}

export function createProvider(config: ProviderConfig, signal?: AbortSignal): ChainProvider {
  if (config.kind === "koios") return new KoiosPreprodProvider(config.token, signal);
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  const Provider = signal ? BlockfrostReader : BlockfrostProvider;
  const provider = new Provider(config.projectId ?? config.url);
  if (!config.projectId || signal) {
    const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
    if (!transport?.defaults || !transport.interceptors?.request) {
      throw new Error("This Mesh version cannot configure provider request deadlines.");
    }
    transport.defaults.timeout = 8_000;
    if (signal) {
      transport.defaults.httpsAgent = readAgent;
      transport.defaults.maxRedirects = 0;
      transport.interceptors.response.use(undefined, (error: { response?: { status?: number }; code?: string }) => {
        throw { status: error.response?.status, code: error.code };
      });
    }
    transport.interceptors.request.use((request: { signal?: AbortSignal }) => {
      request.signal ??= signal ?? AbortSignal.timeout(8_000);
      return request;
    });
  }
  return provider;
}

export function demeterPreprodProvider() {
  const config = publicProvider("preprod", { DEMETER_API_KEY: process.env.DEMETER_API_KEY });
  return config && createProvider(config);
}

export async function resolveNetwork(
  env: Pick<DweltEnv, "provider" | "network">,
  provider: ChainProvider,
): Promise<NetworkInput> {
  return env.provider.kind === "yaci" ? resolveDevnetNetwork(provider) : env.network;
}

export const DEPLOYMENT_FILE = "deployment.json";

export function loadDeployment(path = DEPLOYMENT_FILE): MarketDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as MarketDeployment;
}

export async function createWalletFromEnv(env: DweltEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // Submissions invalidate the shared wallet UTxO cache.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The address index can lag behind transaction confirmation.
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {}
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

export async function submitConfirmed(provider: ChainProvider, built: BuiltTx, outputLabel?: string): Promise<string> {
  const txHash = await signAndSubmit(built);
  const address = outputLabel === undefined ? undefined : built.outputs.find((item) => item.label === outputLabel)?.address;
  await waitForTx(provider, txHash, address);
  return txHash;
}

export async function trackAdaPublication(
  built: Pick<BuiltTx, "txHash" | "validity" | "sign" | "submit">,
  onSigned?: () => void,
) {
  await built.sign({ partial: false });
  onSigned?.();
  return watchAdaPublication(built);
}

export function watchAdaPublication(built: Pick<BuiltTx, "txHash" | "validity" | "submit">) {
  const until = built.validity?.until;
  if (until === undefined) throw new Error("The publication needs a bounded validity interval.");

  let accepted = false;
  let retryAt = 0;
  let deliveryError: string | undefined;
  return async (tipTime: number, confirmedHash?: string, now = Date.now()) => {
    if (confirmedHash === built.txHash) return { state: "confirmed" as const };
    // Give the address index time to expose a transaction included in the last eligible block.
    if (tipTime >= until + 30_000) return { state: "expired" as const };
    if (!accepted && tipTime < until && now < until && now >= retryAt) {
      retryAt = now + 15_000;
      try {
        await built.submit({ signal: AbortSignal.timeout(8_000) });
        accepted = true;
        deliveryError = undefined;
      } catch (error) {
        deliveryError = providerError(error);
      }
    }
    return { state: "pending" as const, validUntilMs: until, ...(deliveryError && { deliveryError }) };
  };
}

export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (!(provider instanceof YaciProvider)) return false;
  if (!/^\d+$/.test(ada) || BigInt(ada) <= 0n) {
    throw new Error("The devnet faucet amount must be a positive whole number of ADA.");
  }
  const lovelace = (BigInt(ada) * 1_000_000n).toString();
  const existing = new Set((await provider.fetchAddressUTxOs(address)).map((utxo) => utxo.input.txHash));
  await provider.addressTopup(address, ada);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const funded = (await provider.fetchAddressUTxOs(address)).some((utxo) =>
      !existing.has(utxo.input.txHash) && utxo.output.amount.some(
        (asset) => asset.unit === "lovelace" && asset.quantity === lovelace,
      ),
    );
    if (funded) return true;
    await wait(2000);
  }
  throw new Error("The devnet faucet funding did not appear in the wallet in time.");
}
