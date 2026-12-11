import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  type BuiltTx,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { KoiosPreprodProvider } from "./koios-provider.js";
import { chainTime, resolveDevnetNetwork, signAndSubmit } from "./ledger.js";
import { DweltMarket } from "./market.js";
import { isDirectMarket, type MarketDeployment } from "./oracle.js";

export * from "./native-history.js";

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosPreprodProvider;

type PublicProvider = { kind: "blockfrost"; url: string; projectId?: string };
type KoiosConfig = { kind: "koios"; token?: string };
export type ProviderConfig = { kind: "yaci"; url: string; adminUrl?: string } | PublicProvider | KoiosConfig;

export function publicProvider(network: Network, env: NodeJS.ProcessEnv): PublicProvider | undefined {
  const projectId = env.BLOCKFROST_PROJECT_ID?.trim();
  if (projectId) {
    if (!projectId.startsWith(network) || projectId.length === network.length) {
      throw new RangeError(`BLOCKFROST_PROJECT_ID must be a ${network} project ID for the selected CARDANO_NETWORK.`);
    }
    return { kind: "blockfrost", url: `https://cardano-${network}.blockfrost.io/api/v0`, projectId };
  }
  const key = env.DEMETER_API_KEY?.trim();
  if (!key) return undefined;
  if (!/^[a-z0-9_-]+$/i.test(key)) throw new RangeError("DEMETER_API_KEY must contain only the port key.");
  return { kind: "blockfrost", url: `https://${key}.cardano-${network}.blockfrost-m1.dmtr.host/api/v0` };
}

export function providerError(error: unknown, env = process.env): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const raw of [env.DEMETER_API_KEY, env.BLOCKFROST_PROJECT_ID, env.KOIOS_API_TOKEN, env.MNEMONIC]) {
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
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK?.trim() || "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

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
      if (process.env.CARDANO_PROVIDER?.trim() === "koios") {
        if (network !== "preprod") throw new RangeError("Koios publisher access requires CARDANO_NETWORK=preprod.");
        provider = { kind: "koios", token: process.env.KOIOS_API_TOKEN?.trim() || undefined };
      } else {
        provider = publicProvider(network, process.env);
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

export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "koios") return new KoiosPreprodProvider(config.token);
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  const provider = new BlockfrostProvider(config.projectId ?? config.url);
  if (!config.projectId) {
    const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
    if (!transport?.defaults || !transport.interceptors?.request) {
      throw new Error("This Mesh version cannot configure Demeter request deadlines.");
    }
    transport.defaults.timeout = 8_000;
    transport.interceptors.request.use((request: { signal?: AbortSignal }) => {
      request.signal ??= AbortSignal.timeout(8_000);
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
export const ADA_MARKET_FILE = "ada-market.json";

export function loadDeployment(path = DEPLOYMENT_FILE): MarketDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as MarketDeployment;
}

export function loadActiveDeployment(network: string, fromDirectory = "."): MarketDeployment | null {
  const direct = loadDeployment(`${fromDirectory}/${ADA_MARKET_FILE}`);
  if (direct && isDirectMarket(direct) && direct.network === network) return direct;
  return loadDeployment(`${fromDirectory}/${DEPLOYMENT_FILE}`);
}

export function saveDeployment(deployment: MarketDeployment, path = DEPLOYMENT_FILE): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`, {
    flag: "wx",
  });
}

export async function createWalletFromEnv(env: DweltEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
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

export async function connectMarket<D extends MarketDeployment>(env: DweltEnv, deployment: D) {
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const market = new DweltMarket({ provider, wallet, network, deployment });
  return { market, network, wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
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
    } catch {
      // not indexed yet
    }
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
    if (!accepted && now < until && now >= retryAt) {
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

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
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

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on public networks (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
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
