import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { hasBundledBlueprint } from "./blueprint.js";
import { MAINNET_FEEDS, pairId, nativeSymbols, isNativePair, type NativePair } from "./feed-catalog.js";
import { poolService } from "./pool-service.js";
import { feedSources, liveSources, shareFeedRead } from "./feed-failover.js";
import { resolveDevnetNetwork } from "./ledger.js";
import { DweltLending, parseLendingDeployment, type LendingDeployment } from "./lending.js";
import { nativeChartCache } from "./native-chart.js";
import { NativeFeedArchive, nativeHistoryIdentity, nativeHistoryProvider } from "./native-history.js";
import { createProvider, loadDeployment, providerName, publicProvider, type ProviderConfig } from "./node.js";
import { DweltOracle, isDirectMarket, nativeFeedIdentity, type NativeFeedDeployment } from "./oracle.js";

const root = new URL("./", import.meta.url);
const chainPrefix = "/api/demo/chain/";
const mainnetPath = "/api/feeds/mainnet";
const pools = poolService();
const nativeHistoryPath = "/api/demo/native-history";
const lendingConfigPath = "/api/demo/lending-config";
const lendingPoolPath = "/api/demo/lending-pool";
const collateralPath = "/api/demo/collateral";
const histories = new Map<NativePair, { key: string; ready: Promise<ReturnType<typeof nativeChartCache>> }>();
const readers = new Map<string, { key: string; read: ReturnType<typeof buildFeedReader> }>();
const marketReaders = new Map<NativePair, { key: string; read: ReturnType<typeof buildMarketReader> }>();
const pins = new Map<NativePair, { key: string; identity: ReturnType<typeof nativeFeedIdentity> }>();

function readFile(path: string): string {
  try {
    return readFileSync(new URL(path, root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function connection() {
  const env = { ...parse(readFile("../.env.local")), ...parse(readFile("../../.env")), ...process.env };
  const indexer = env.INDEXER_URL?.trim();
  if (indexer) return { network: "devnet", kind: "yaci", url: indexer, key: undefined, koiosToken: undefined } as const;

  const network = env.CARDANO_NETWORK?.trim() || "preview";
  if (network !== "preprod" && network !== "preview") throw new Error("Select Preprod or Preview for the demo.");
  const provider = publicProvider(network, env);
  return { network, kind: "blockfrost", url: provider?.url, key: provider?.projectId,
    koiosToken: env.KOIOS_API_TOKEN?.trim() || undefined } as const;
}

type Connection = ReturnType<typeof connection>;

function readProviders(active: Connection): ProviderConfig[] {
  const configs: ProviderConfig[] = [];
  if (active.url) configs.push({ kind: active.kind, url: active.url, projectId: active.key });
  if (active.network === "preprod") configs.push({ kind: "koios", token: active.koiosToken });
  return configs;
}

function historyProvider(config: ProviderConfig) {
  const provider = createProvider(config);
  const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
  if (transport?.defaults) transport.defaults.timeout = 8_000;
  return provider;
}

let live: { key: string; read: ReturnType<typeof liveSources<ProviderConfig>> } | undefined;

function currentSources(configs: ProviderConfig[]) {
  const key = JSON.stringify(configs);
  if (live?.key !== key) {
    live = { key, read: liveSources(configs, (source, reason) => {
      console.warn(`[Dwelt] ${providerName(source)} read failed (${reason})`);
    }) };
  }
  return live.read;
}

function buildFeedReader(network: Connection["network"], deployment: NativeFeedDeployment, configs: ProviderConfig[], includePoolSpot: boolean) {
  const fromSource = currentSources(configs);
  return shareFeedRead(() => fromSource(async (config, signal) => {
    const provider = createProvider(config, signal);
    const oracle = new DweltOracle({ provider, deployment,
      network: network === "devnet" ? await resolveDevnetNetwork(provider) : network });
    return { network, deployment, identity: { address: oracle.address, policyId: oracle.policyId, tokenName: deployment.feedName },
      reading: await oracle.read({ includePoolSpot }) };
  }));
}

function buildMarketReader(deployment: LendingDeployment, configs: ProviderConfig[]) {
  const fromSource = currentSources(configs);
  return shareFeedRead(() => fromSource(async (config, signal) => {
    const provider = createProvider(config, signal);
    const market = new DweltLending({ provider, network: "preprod", deployment });
    const { pool, receipts, loans } = await market.snapshot();
    return { network: deployment.network, poolUnit: market.poolUnit,
      outputs: [pool, ...receipts, ...loans].map(state => state.utxo) };
  }));
}

function pinnedIdentity(pair: NativePair, deployment: NativeFeedDeployment | null) {
  if (!deployment || !hasBundledBlueprint()) return null;
  const key = JSON.stringify(deployment);
  const cached = pins.get(pair);
  if (cached?.key === key) return cached.identity;
  const identity = nativeFeedIdentity(deployment, 0);
  pins.set(pair, { key, identity });
  return identity;
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value));
}

function nativeDeployment(network: string, pair: NativePair): NativeFeedDeployment | null {
  const paths = pair === "usdcx-ada-v2" ? ["../../deployments/preprod-usdcx-v2.json"] :
    pair === "tmin-ada-v2" ? ["../../deployments/preprod-tmin-v2.json"] :
    pair === "tusdm-ada-v2" ? ["../../deployments/preprod-tusdm-v2.json"] :
    pair === "tusdm-ada" ? ["../../deployments/preprod-tusdm.json"] :
    ["../native-feed.json", "../../deployments/preprod.json"];
  for (const path of paths) {
    const deployment = loadDeployment(fileURLToPath(new URL(path, root)));
    if (deployment && !isDirectMarket(deployment) && !deployment.usd &&
        deployment.feedVersion === "native" && deployment.network === network &&
        !!deployment.aggregation === pair.endsWith("-v2") &&
        (!pair || (network === "preprod" && deployment.baseSymbol === nativeSymbols[pair] &&
          deployment.quoteSymbol === "ADA"))) {
      return { ...deployment, feedVersion: "native", network };
    }
  }
  return null;
}

function lendingDeployment(network: string, feed: NativeFeedDeployment | null, pair: NativePair): LendingDeployment | null {
  if (!feed || feed.aggregation) return null;
  const paths = pair === "tusdm-ada" ? ["../../deployments/preprod-tusdm-lending.json"] :
    ["../lending-pool.json", "../../deployments/preprod-lending.json"];
  for (const path of paths) {
    const file = readFile(path);
    if (!file) continue;
    const deployment = parseLendingDeployment(JSON.parse(file));
    if (deployment.network !== network) continue;
    const pinned = deployment.feed;
    if (pinned.network !== network || pinned.poolAddress !== feed.poolAddress ||
        pinned.baseSymbol !== feed.baseSymbol || pinned.quoteSymbol !== feed.quoteSymbol ||
        pinned.feedName !== feed.feedName || pinned.registrationSeed?.txHash !== feed.registrationSeed?.txHash ||
        pinned.registrationSeed?.outputIndex !== feed.registrationSeed?.outputIndex ||
        pinned.settings.seedUtxo.txHash !== feed.settings.seedUtxo.txHash ||
        pinned.settings.seedUtxo.outputIndex !== feed.settings.seedUtxo.outputIndex ||
        pinned.settings.authKeyHash !== feed.settings.authKeyHash || pinned.settings.applyDelay !== feed.settings.applyDelay ||
        pinned.source.poolScriptHash !== feed.source.poolScriptHash || pinned.source.authPolicy !== feed.source.authPolicy ||
        pinned.source.authName !== feed.source.authName || pinned.source.lpName !== feed.source.lpName ||
        pinned.source.base.policyId !== feed.source.base.policyId || pinned.source.base.tokenName !== feed.source.base.tokenName ||
        pinned.source.quote.policyId !== feed.source.quote.policyId || pinned.source.quote.tokenName !== feed.source.quote.tokenName ||
        pinned.baseDecimals !== feed.baseDecimals || pinned.quoteDecimals !== feed.quoteDecimals ||
        pinned.windowMs !== feed.windowMs || pinned.maxStalenessMs !== feed.maxStalenessMs || pinned.warmup !== feed.warmup) {
      throw new Error("The lending pool is pinned to a different native feed.");
    }
    return deployment;
  }
  return null;
}

async function requestBody(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += data.length;
    if (length > 128 * 1024) throw new RangeError("Request exceeds the demo transaction limit.");
    buffers.push(data);
  }
  return Buffer.concat(buffers);
}

const chainRead = /^(?:addresses\/[a-z_0-9]+\/utxos(?:\/[a-f0-9]+)?|assets\/[a-f0-9]+\/(?:addresses|transactions)|blocks\/latest|epochs\/(?:latest|\d+)\/parameters|genesis|scripts\/[a-f0-9]+(?:\/cbor)?|txs\/[a-f0-9]+(?:\/utxos)?)$/;
const chainWrite = /^(?:tx\/submit|utils\/txs\/evaluate(?:\/utxos)?)$/;

export function demoApi(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const path = new URL(req.url ?? "/", "http://localhost");
  const mainnet = path.pathname === mainnetPath || path.pathname.startsWith(mainnetPath + "/");
  if (!mainnet && path.pathname !== "/api/feeds" && path.pathname !== collateralPath && path.pathname !== lendingPoolPath &&
      path.pathname !== nativeHistoryPath && path.pathname !== lendingConfigPath && !path.pathname.startsWith(chainPrefix)) return next();

  void (async () => {
    if (mainnet) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Pool prices are read-only." });
      }
      const catalogue = path.pathname === mainnetPath;
      if (path.search && path.search !== (catalogue ? "?history=cached" : "?wait=history")) {
        return json(res, 400, { message: "Use a listed pool identifier." });
      }
      if (catalogue) {
        const prices = await pools.list(path.search === "?history=cached");
        return json(res, prices.some(price => price.sample) ? 200 : 503, prices);
      }
      const feed = MAINNET_FEEDS.find(item => path.pathname === mainnetPath + "/" + pairId(item));
      if (!feed) return json(res, 404, { message: "Unknown pool." });
      const result = await pools.detail(feed, path.search === "?wait=history");
      return json(res, result.sample ? 200 : 503, result);
    }
    const active = connection();
    let pair: NativePair = "";
    if (!path.pathname.startsWith(chainPrefix) && path.search) {
      const params = [...path.searchParams];
      if (params.length !== 1 || params[0][0] !== "pair" || !params[0][1] || !isNativePair(params[0][1])) {
        return json(res, 400, { message: "Unknown native feed." });
      }
      pair = params[0][1];
    }
    if (path.pathname === lendingConfigPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for lending configuration." });
      }
      const feed = nativeDeployment(active.network, pair);
      if (pair && !feed) return json(res, 503, { code: "not_deployed", message: nativeSymbols[pair] + "/ADA is unavailable on this network." });
      return json(res, 200, { network: active.network, kind: active.kind, connected: Boolean(active.url),
        feed, nativeIdentity: pinnedIdentity(pair, feed), deployment: lendingDeployment(active.network, feed, pair) });
    }
    if (path.pathname === lendingPoolPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for lending balances." });
      }
      const deployment = lendingDeployment(active.network, nativeDeployment(active.network, pair), pair);
      if (!deployment || active.network !== "preprod") return json(res, 404, { message: "Unknown Preprod market." });
      const configs = readProviders(active);
      const key = JSON.stringify([deployment, configs]);
      let reader = marketReaders.get(pair);
      if (reader?.key !== key) {
        reader = { key, read: buildMarketReader(deployment, configs) };
        marketReaders.set(pair, reader);
      }
      try {
        return json(res, 200, await reader.read());
      } catch {
        return json(res, 503, { message: "Could not verify the lending pool." });
      }
    }
    if (path.pathname === "/api/feeds" || path.pathname === collateralPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET to read the feed." });
      }
      const deployment = nativeDeployment(active.network, pair);
      if (!deployment) return json(res, 503, { message: "A native Dwelt feed has not been deployed on this network." });
      const configs = readProviders(active);
      if (!configs.length) return json(res, 503, { message: "Configure a Cardano provider to read this feed." });
      const key = JSON.stringify([deployment, configs]);
      try {
        const id = path.pathname + ":" + pair;
        let feedReader = readers.get(id);
        if (feedReader?.key !== key) {
          feedReader = { key, read: buildFeedReader(active.network, deployment, configs, path.pathname === "/api/feeds") };
          readers.set(id, feedReader);
        }
        return json(res, 200, await feedReader.read());
      } catch {
        return json(res, 503, { message: "The current Dwelt reading could not be verified. Retrying." });
      }
    }
    if (path.pathname === nativeHistoryPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for native feed history." });
      }
      const deployment = nativeDeployment(active.network, pair);
      const configs = readProviders(active);
      if (!deployment || !configs.length) {
        return json(res, 503, { message: "The active native feed history is unavailable." });
      }
      const cacheKey = JSON.stringify([configs, deployment]);
      let entry = histories.get(pair);
      if (entry?.key !== cacheKey) {
        if (entry) void entry.ready.then(cache => cache.close(), () => {});
        const ready = (async () => {
          const providers = configs.map(config => ({ provider: historyProvider(config), kind: config.kind }));
          const { provider } = providers[0];
          const network = active.network === "devnet" ? await resolveDevnetNetwork(provider) : active.network;
          const identity = nativeHistoryIdentity({ network, provider }, deployment);
          const sources = providers.map(({ provider, kind }) =>
            nativeHistoryProvider(provider, kind, identity, kind === "blockfrost" ? 100 : undefined));
          const archives = process.env.DWELT_ARCHIVES;
          const cache = archives && network === "preprod"
            ? nativeChartCache(identity, null, async () => new NativeFeedArchive(
              join(archives, identity.composite ? "v2" : "", nativeSymbols[pair] + "-ADA"), identity))
            : nativeChartCache(identity, feedSources(sources[0], sources[1]));
          await cache.restore();
          return cache;
        })();
        entry = { key: cacheKey, ready };
        histories.set(pair, entry);
      }
      try {
        return json(res, 200, (await entry.ready).read());
      } catch {
        if (histories.get(pair) === entry) histories.delete(pair);
        return json(res, 503, { message: "The active native feed history could not be initialized." });
      }
    }
    if (!active.url) return json(res, 503, { message: "Configure a Cardano provider for the demo." });

    const endpoint = path.pathname.slice(chainPrefix.length);
    if (!(req.method === "GET" && chainRead.test(endpoint)) && !(req.method === "POST" && chainWrite.test(endpoint))) {
      return json(res, 404, { message: "Endpoint unavailable." });
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (active.key) headers.project_id = active.key;
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    const target = new URL(`${endpoint}${path.search}`, `${active.url.replace(/\/+$/, "")}/`);
    const response = await fetch(target, {
      method: req.method, headers, body: req.method === "POST" ? await requestBody(req) : undefined,
      signal: AbortSignal.timeout(20_000), redirect: "error",
    });
    if (response.status >= 300 && response.status < 400 || [401, 403, 429].includes(response.status) || response.status >= 500) {
      await response.body?.cancel();
      return json(res, 503, { message: "The demo provider is unavailable." });
    }
    const body = Buffer.from(await response.arrayBuffer());
    if ([active.key, process.env.DEMETER_API_KEY].some(value => value && body.includes(value))) {
      return json(res, 502, { message: "Invalid provider response." });
    }
    res.writeHead(response.status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(body);
  })().catch((error: unknown) => {
    if (res.headersSent) return res.end();
    const invalid = error instanceof RangeError || (error instanceof Error && error.message.startsWith("Select "));
    json(res, invalid ? 400 : 502, { message: invalid && error instanceof Error ? error.message : "The demo provider is unavailable." });
  });
}

export function startDemo(cacheDir: string) {
  const stop = pools.start(cacheDir);
  return () => {
    stop();
    closeHistory();
  };
}

function closeHistory() {
  for (const entry of histories.values()) void entry.ready.then(cache => cache.close(), () => {});
  histories.clear();
}
