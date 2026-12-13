import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBundledBlueprint } from "./blueprint.js";
import { feedApi, type FeedSource } from "./feed-api.js";
import { liveSources } from "./feed-failover.js";
import { nativeChartCache } from "./native-chart.js";
import { NativeFeedArchive, nativeHistoryIdentity, nativeHistoryProvider } from "./native-history.js";
import { createProvider, loadEnv, providerName, type ProviderConfig } from "./node.js";
import { DweltOracle, type NativeFeedDeployment } from "./oracle.js";
import { compositeFeeds, feeds, type Feed } from "./sdk/feeds.js";

function source(feed: Feed, file: string, primary: ProviderConfig, fromSource: ReturnType<typeof liveSources<ProviderConfig>>): FeedSource {
  const path = join(fileURLToPath(new URL("../../deployments/", import.meta.url)), file);
  const deployment = JSON.parse(readFileSync(path, "utf8")) as NativeFeedDeployment;
  const { network } = feed;
  const provider = createProvider(primary);
  const pin = nativeHistoryIdentity({ network, provider }, deployment);
  if (Boolean(pin.composite) !== ("version" in feed) || pin.address !== feed.address || pin.policyId !== feed.policyId || pin.tokenName !== feed.tokenName ||
      pin.base.policyId + pin.base.tokenName !== feed.baseUnit || pin.quote.policyId || pin.quote.tokenName ||
      pin.scale !== feed.scale || deployment.baseDecimals !== feed.baseDecimals || deployment.quoteDecimals !== feed.quoteDecimals ||
      pin.windowMs !== feed.windowMs || pin.maxStalenessMs !== feed.maxStalenessMs || pin.warmup !== feed.warmup ||
      deployment.baseSymbol + "/" + deployment.quoteSymbol !== feed.pair) throw new Error("Preprod manifest and SDK differ");

  const read = () => fromSource(async (config, signal) => {
    const provider = createProvider(config, signal);
    const oracle = new DweltOracle({ provider, network, deployment });
    return oracle.read({ includePoolSpot: false });
  });

  const archives = process.env.DWELT_ARCHIVES;
  const history = archives
    ? nativeChartCache(pin, null, async () => new NativeFeedArchive(join(archives, pin.composite ? "v2" : "", feed.pair.replace("/", "-")), pin))
    : nativeChartCache(pin, nativeHistoryProvider(provider, primary.kind, pin));
  history.read();
  const timer = setInterval(() => history.read(), 30_000);
  return { feed, read, history: history.read, close() { clearInterval(timer); history.close(); } };
}

function start() {
  const config = loadEnv(undefined, false, "preprod");
  if (!config.ok || config.env.network !== "preprod" || config.env.provider.kind === "yaci") {
    throw new Error("The public feeds require a Preprod provider and no active devnet.");
  }
  if (!hasBundledBlueprint()) throw new Error("Build the contracts with just build before starting the API.");
  const primary = config.env.provider;
  const providers: ProviderConfig[] = [primary];
  if (primary.kind === "blockfrost") providers.push({ kind: "koios", token: process.env.KOIOS_API_TOKEN?.trim() || undefined });
  const fromSource = liveSources(providers, (provider, reason) => {
    console.warn(`[Dwelt] ${providerName(provider)} read failed (${reason})`);
  });
  const port = Number(process.env.PORT ?? 8790);
  const host = process.env.HOST || "127.0.0.1";
  const api = feedApi([
    source(feeds["tMIN/ADA"], "preprod.json", primary, fromSource),
    source(feeds["tUSDM/ADA"], "preprod-tusdm.json", primary, fromSource),
    source(compositeFeeds["tMIN/ADA"], "preprod-tmin-v2.json", primary, fromSource),
    source(compositeFeeds["tUSDM/ADA"], "preprod-tusdm-v2.json", primary, fromSource),
    source(compositeFeeds["USDCx/ADA"], "preprod-usdcx-v2.json", primary, fromSource),
  ]);
  process.once("SIGTERM", api.close);
  process.once("SIGINT", api.close);
  api.server.on("error", error => { console.error(error.message); api.close(); process.exitCode = 1; });
  api.server.listen(port, host, () => console.log(`Dwelt Preprod API listening on ${host}:${port}`));
}

start();
