import { BlockfrostProvider, YaciProvider } from "@meshsdk/core";
import { DweltLending } from "../src/lending.js";
import { resolveDevnetNetwork } from "../src/ledger.js";
import { apiUrl } from "./feed-requests";
import type { DemoConfig } from "./native-feed";
import type { Session } from "./wallet";

export { BrowserWallet, deserializeAddress } from "@meshsdk/core";

export type Connection = {
  market?: DweltLending;
  provider: BlockfrostProvider | YaciProvider;
  config: DemoConfig;
};

export async function connectMarket(config: DemoConfig, session: Session | null): Promise<Connection> {
  const url = new URL(apiUrl("/api/demo/chain/"), window.location.origin).href;
  const provider = config.kind === "yaci" ? new YaciProvider(url) : new BlockfrostProvider(url);
  if (!config.connected || !(config.deployment || config.feed)) return { config, provider };
  const network = config.network === "devnet" ? await resolveDevnetNetwork(provider) : config.network;
  const notBeforeMs = network === "preprod" ? () => Date.now() - 5_000 : undefined;
  const input = { provider, network, wallet: session?.wallet, notBeforeMs };
  const deployed = config.deployment;
  const market = deployed ? new DweltLending({ ...input, deployment: deployed }) : undefined;
  const pin = config.nativeIdentity;
  if (market && (!pin || market.oracle.policyId !== pin.policyId || market.oracle.address !== pin.address ||
      market.deployment.feed.feedName !== pin.feedName)) {
    throw new Error("The lending pool does not match the selected oracle.");
  }
  return { provider, market, config };
}
