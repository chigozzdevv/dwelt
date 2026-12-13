import { compositeFeeds, Dwelt, feeds, type Feed, type Price } from "dwelt-sdk";
import { useEffect, useState } from "react";
import type { DemoConfig } from "./native-feed";

export function sdkFeed(config: DemoConfig): Feed | undefined {
  const pin = config.nativeIdentity;
  const deployment = config.deployment?.feed ?? config.feed;
  if (config.network !== "preprod" || !pin || !deployment?.source?.base || deployment.network !== config.network ||
      deployment.source.quote?.policyId !== "" || deployment.source.quote.tokenName !== "" ||
      (deployment.quoteSymbol ?? "ADA") !== "ADA" || (deployment.quoteDecimals ?? 6) !== 6) return;
  const registry = deployment.aggregation ? compositeFeeds : feeds;
  return Object.values(registry).find(feed => pin.address === feed.address && pin.policyId === feed.policyId &&
    pin.feedName === feed.tokenName && deployment.feedName === feed.tokenName &&
    feed.pair === deployment.baseSymbol + "/ADA" && feed.baseDecimals === deployment.baseDecimals &&
    feed.baseUnit === deployment.source.base.policyId + deployment.source.base.tokenName &&
    feed.windowMs === deployment.windowMs && feed.maxStalenessMs === deployment.maxStalenessMs &&
    feed.warmup === deployment.warmup);
}

type Stream = { feed: Feed; value?: Price; failed?: boolean };

export function watchPrice(feed: Feed, onChange: (state: Stream) => void) {
  const client = new Dwelt({ network: "preprod", version: "version" in feed ? feed.version : "v1",
    baseUrl: import.meta.env.VITE_DWELT_API_URL || undefined });
  let generation = 0;
  function publish(value: Price) {
    generation++;
    onChange({ feed, value });
  }
  const stop = client.subscribe(feed.pair, publish, {
    async onError() {
      const request = ++generation;
      try {
        const value = await client.getPrice(feed.pair);
        if (request === generation) publish(value);
      } catch {
        if (request === generation) onChange({ feed, failed: true });
      }
    },
  });
  return () => { generation++; stop(); };
}

export function useSdkPrice(config: DemoConfig | undefined) {
  const feed = config && sdkFeed(config);
  const [snapshot, update] = useState<Stream>();
  useEffect(() => {
    update(undefined);
    if (feed) return watchPrice(feed, update);
  }, [feed]);
  return { feed, snapshot: snapshot?.feed === feed ? snapshot : undefined };
}
