import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { defineConfig, type Connect } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { hasBundledBlueprint } from "../src/blueprint.js";
import { MAINNET_FEEDS, pairId } from "../src/feed-catalog.js";
import { poolService } from "../src/pool-service.js";
import { feedSources, providerUnavailable, shareFeedRead } from "../src/feed-failover.js";
import { resolveDevnetNetwork } from "../src/ledger.js";
import { parseLendingDeployment, type LendingDeployment } from "../src/lending.js";
import { nativeChartCache } from "../src/native-chart.js";
import { nativeHistoryIdentity, nativeHistoryProvider } from "../src/native-history.js";
import { createProvider, loadDeployment, publicProvider, type ProviderConfig } from "../src/node.js";
import { DweltOracle, isDirectMarket, nativeFeedIdentity, type NativeFeedDeployment } from "../src/oracle.js";

const root = new URL("./", import.meta.url);
const chainPrefix = "/api/demo/chain/";
const mainnetPath = "/api/feeds/mainnet";
const pools = poolService();
const nativeHistoryPath = "/api/demo/native-history";
const lendingConfigPath = "/api/demo/lending-config";
let nativeChartHistory: { identity: string; ready: Promise<ReturnType<typeof nativeChartCache>> } | undefined;
let feedReader: { key: string; read: ReturnType<typeof buildFeedReader> } | undefined;
let pinnedFeed: { key: string; identity: ReturnType<typeof nativeFeedIdentity> } | undefined;

function readFile(path: string): string {
  try {
    return readFileSync(new URL(path, root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function connection() {
  const env = { ...parse(readFile("../../.env")), ...parse(readFile("../.env.local")), ...process.env };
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

function readProvider(config: ProviderConfig, signal?: AbortSignal) {
  const provider = createProvider(config);
  const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
  if (transport?.defaults) {
    transport.defaults.timeout = 8_000;
    if (signal) transport.defaults.signal = signal;
  }
  return provider;
}

function buildFeedReader(network: Connection["network"], deployment: NativeFeedDeployment, configs: ProviderConfig[]) {
  const fromSource = feedSources(configs[0], configs[1]);
  return shareFeedRead(() => fromSource(async config => {
    // Mesh may paginate a single read. Bound the whole attempt before trying the backup.
    const provider = readProvider(config, AbortSignal.timeout(10_000));
    const oracle = new DweltOracle({ provider, deployment,
      network: network === "devnet" ? await resolveDevnetNetwork(provider) : network });
    return { network, deployment, identity: { address: oracle.address, policyId: oracle.policyId, tokenName: deployment.feedName },
      reading: await oracle.read() };
  }));
}

function pinnedIdentity(deployment: NativeFeedDeployment | null) {
  if (!deployment || !hasBundledBlueprint()) return null;
  const key = JSON.stringify(deployment);
  if (pinnedFeed?.key !== key) pinnedFeed = { key, identity: nativeFeedIdentity(deployment, 0) };
  return pinnedFeed.identity;
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value));
}

function nativeDeployment(network: string): NativeFeedDeployment | null {
  const paths = ["../native-feed.json", "../../deployments/preprod.json"];
  for (const path of paths) {
    const deployment = loadDeployment(fileURLToPath(new URL(path, root)));
    if (deployment && !isDirectMarket(deployment) && !deployment.usd &&
        deployment.feedVersion === "native" && deployment.network === network) {
      return { ...deployment, feedVersion: "native", network };
    }
  }
  return null;
}

function lendingDeployment(network: string, feed: NativeFeedDeployment | null): LendingDeployment | null {
  if (!feed) return null;
  for (const path of ["../lending-pool.json", "../../deployments/preprod-lending.json"]) {
    const file = readFile(path);
    if (!file) continue;
    const deployment = parseLendingDeployment(JSON.parse(file));
    if (deployment.network !== network) continue;
    const pinned = deployment.feed;
    if (pinned.feedName !== feed.feedName || pinned.registrationSeed?.txHash !== feed.registrationSeed?.txHash ||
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

const demoApi: Connect.NextHandleFunction = (req, res, next) => {
  const path = new URL(req.url ?? "/", "http://localhost");
  const mainnet = path.pathname === mainnetPath || path.pathname.startsWith(mainnetPath + "/");
  if (!mainnet && path.pathname !== "/api/feeds" &&
      path.pathname !== nativeHistoryPath && path.pathname !== lendingConfigPath && !path.pathname.startsWith(chainPrefix)) return next();

  void (async () => {
    if (mainnet) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Pool prices are read-only." });
      }
      if (path.search) return json(res, 400, { message: "Use a listed pool identifier." });
      if (path.pathname === mainnetPath) {
        const prices = await pools.list();
        return json(res, prices.some(price => price.sample) ? 200 : 503, prices);
      }
      const feed = MAINNET_FEEDS.find(item => path.pathname === mainnetPath + "/" + pairId(item));
      if (!feed) return json(res, 404, { message: "Unknown pool." });
      const result = await pools.detail(feed);
      return json(res, result.sample ? 200 : 503, result);
    }
    const active = connection();
    if (path.pathname === lendingConfigPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for lending configuration." });
      }
      const feed = nativeDeployment(active.network);
      return json(res, 200, { network: active.network, kind: active.kind, connected: Boolean(active.url),
        feed, nativeIdentity: pinnedIdentity(feed), deployment: lendingDeployment(active.network, feed) });
    }
    if (path.pathname === "/api/feeds") {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET to read the feed." });
      }
      const deployment = nativeDeployment(active.network);
      if (!deployment) return json(res, 503, { message: "A native Dwelt feed has not been deployed on this network." });
      const configs = readProviders(active);
      if (!configs.length) return json(res, 503, { message: "Configure a Cardano provider to read this feed." });
      const key = JSON.stringify([deployment, configs]);
      try {
        if (feedReader?.key !== key) feedReader = { key, read: buildFeedReader(active.network, deployment, configs) };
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
      if (path.search) return json(res, 400, { message: "Native history uses the active native market." });
      const deployment = nativeDeployment(active.network);
      const configs = readProviders(active);
      if (!deployment || !configs.length) {
        return json(res, 503, { message: "The active native feed history is unavailable." });
      }
      const cacheKey = JSON.stringify([configs, deployment]);
      if (nativeChartHistory?.identity !== cacheKey) {
        const previous = nativeChartHistory;
        if (previous) void previous.ready.then(cache => cache.close(), () => {});
        const ready = (async () => {
          const providers = configs.map(config => ({ provider: readProvider(config), kind: config.kind }));
          const { provider } = providers[0];
          const network = active.network === "devnet" ? await resolveDevnetNetwork(provider) : active.network;
          const identity = nativeHistoryIdentity({ network, provider }, deployment);
          const sources = providers.map(({ provider, kind }) =>
            nativeHistoryProvider(provider, kind, identity, kind === "blockfrost" ? 100 : undefined));
          const cache = nativeChartCache(identity, feedSources(sources[0], sources[1], providerUnavailable));
          await cache.restore();
          return cache;
        })();
        nativeChartHistory = { identity: cacheKey, ready };
      }
      const entry = nativeChartHistory;
      try {
        return json(res, 200, (await entry.ready).read());
      } catch {
        if (nativeChartHistory === entry) nativeChartHistory = undefined;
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
    res.writeHead(response.status, {
      "Content-Type": response.headers.get("content-type") ?? "application/json",
      "Cache-Control": "no-store",
    });
    res.end(Buffer.from(await response.arrayBuffer()));
  })().catch((error: unknown) => {
    if (res.headersSent) return res.end();
    const invalid = error instanceof RangeError || (error instanceof Error && error.message.startsWith("Select "));
    json(res, invalid ? 400 : 502, { message: invalid && error instanceof Error ? error.message : "The demo provider is unavailable." });
  });
};

export default defineConfig({
  root: fileURLToPath(root),
  build: { outDir: "../dist/client", emptyOutDir: true },
  plugins: [nodePolyfills({ include: ["buffer", "crypto", "events", "process", "stream", "string_decoder", "util"] }), {
    name: "dwelt-demo",
    configureServer(server) {
      server.middlewares.use(demoApi);
      server.httpServer?.once("close", closeHistory);
    },
    configurePreviewServer(server) {
      server.middlewares.use(demoApi);
      server.httpServer.once("close", closeHistory);
    },
  }],
});

function closeHistory() {
  const entry = nativeChartHistory;
  nativeChartHistory = undefined;
  if (entry) void entry.ready.then(cache => cache.close(), () => {});
}
