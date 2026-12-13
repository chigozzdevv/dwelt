import type { ReactNode } from "react";
import { compositeFeeds, feeds } from "dwelt-sdk";
import { Code, Install, PriceExample } from "./docs-code";

export type Guide = {
  group: string;
  path: string;
  title: string;
  description: string;
  sections: { id: string; title: string; content: ReactNode }[];
};

const api = "https://dwelt.trydepth.xyz";
export const repo = "https://github.com/chigozzdevv/dwelt";
const client = `import { Dwelt } from "dwelt-sdk";

const dwelt = new Dwelt({ network: "preprod" });`;

function Registry({ version }: { version: "v1" | "v2" }) {
  const registry = version === "v1" ? feeds : compositeFeeds;
  return <table>
    <thead><tr><th>Pair</th><th>Token decimals</th><th>Feed address</th></tr></thead>
    <tbody>{Object.values(registry).map(({ pair, baseDecimals, address }) => <tr key={pair}>
      <td><a href={`${api}/${version}/feeds/${pair.replace("/", "-")}`}>{pair}</a></td>
      <td>{baseDecimals}</td>
      <td><a href={`https://preprod.cardanoscan.io/address/${address}`} title={address}>
        {address.slice(0, 13)}…{address.slice(-6)} ↗
      </a></td>
    </tr>)}</tbody>
  </table>;
}

export const guides: Guide[] = [
  {
    group: "Get started", path: "/docs", title: "Quickstart",
    description: "Read a token price in ADA on Cardano Preprod. No wallet or API key required.",
    sections: [
      {
        id: "install", title: "Install the SDK",
        content: <Install />,
      },
      {
        id: "price", title: "Read a price",
        content: <>
          <p>Run this example to get the time-weighted average price (TWAP) of one tUSDM in ADA.</p>
          <PriceExample />
          <p>Use <code>price</code> only when <code>status</code> is <code>live</code>. Other <a href="/docs/status">feed states</a> return a null price.</p>
        </>,
      },
      {
        id: "subscribe", title: "Subscribe to updates",
        content: <>
          <p>Get the current reading, then receive each change in price or status.</p>
          <Code title="stream.ts">{`${client}
const stop = dwelt.subscribe("tUSDM/ADA", feed => {
  console.log(feed.status === "live" ? feed.price : feed.status);
}, { onError: console.error });`}</Code>
          <p>Call <code>stop()</code> to disconnect. The SDK reconnects after network errors and marks expired readings stale.</p>
        </>,
      },
      {
        id: "server", title: "Use your own server",
        content: <p>The SDK connects to Dwelt’s hosted API by default. <a href="/docs/self-host">Run the API yourself</a> and set <code>baseUrl</code> to use your own Cardano provider.</p>,
      },
    ],
  },
  {
    group: "Get started", path: "/docs/feeds", title: "Price feeds",
    description: "Choose a Preprod feed by pair and version. Each price is in ADA per whole token.",
    sections: [
      {
        id: "native", title: "Native feeds",
        content: <>
          <p>The SDK defaults to <code>v1</code>. These feeds read Minswap V2 reserves and price collateral in the <a href="/demo">lending demo</a>.</p>
          <Registry version="v1" />
        </>,
      },
      {
        id: "composite", title: "Composite feeds",
        content: <>
          <p>Select <code>v2</code> to inspect pool depth, reserve activity and agreement. Check <code>sources</code> for each pool’s status.</p>
          <Registry version="v2" />
          <Code title="sources.ts">{`import { Dwelt } from "dwelt-sdk";

const dwelt = new Dwelt({ network: "preprod", version: "v2" });
const feed = await dwelt.getPrice("USDCx/ADA");
console.log(feed.status, feed.sources);`}</Code>
          <p>A suspended feed can still report pool depths. Depth is in lovelace. One ADA equals 1,000,000 lovelace.</p>
        </>,
      },
      {
        id: "identity", title: "Identify a feed",
        content: <>
          <p>Each version has its own on-chain identity. Pin the address, policy ID, token name and asset units in your integration.</p>
          <Code title="identity.ts">{`import { feeds, compositeFeeds } from "dwelt-sdk";

const native = feeds["tUSDM/ADA"];
const composite = compositeFeeds["tUSDM/ADA"];
console.log(native.address, native.policyId, native.tokenName);
console.log(composite.address, composite.baseUnit);`}</Code>
        </>,
      },
    ],
  },
  {
    group: "Get started", path: "/docs/status", title: "Feed status",
    description: "Check the status before using a reading. Only a live feed returns a price.",
    sections: [
      {
        id: "states", title: "Price availability",
        content: <table>
          <thead><tr><th>Status</th><th>How to handle it</th></tr></thead>
          <tbody>
            <tr id="live"><td><code>live</code></td><td>Use the price until <code>expiresAtMs</code>.</td></tr>
            <tr id="warming"><td><code>warming</code></td><td>Wait for enough confirmed observations to cover the averaging window.</td></tr>
            <tr id="stale"><td><code>stale</code></td><td>Discard the expired price and wait for a fresh reading.</td></tr>
            <tr id="thin"><td><code>thin</code></td><td>Wait for the pool to meet its minimum depth.</td></tr>
            <tr id="paused"><td><code>paused</code></td><td>Wait for observations to resume and the feed to return to live.</td></tr>
            <tr id="suspended"><td><code>suspended</code></td><td>Check <code>sources</code> for inactive, shallow or disagreeing pools.</td></tr>
          </tbody>
        </table>,
      },
      {
        id: "expiry", title: "Check a saved reading",
        content: <>
          <p>Preprod readings expire six minutes after observation. Call <code>checkExpiry</code> each time you reuse a snapshot.</p>
          <Code title="expiry.ts">{`import { checkExpiry, type Price } from "dwelt-sdk";

function currentPrice(saved: Price) {
  const feed = checkExpiry(saved);
  return feed.status === "live" ? feed.price : null;
}`}</Code>
          <p>If a request fails, the current status is unknown. Retry the read before relying on a price.</p>
        </>,
      },
      {
        id: "timing", title: "Time fields",
        content: <><p><code>observedAtMs</code> marks the latest observation. <code>asOfMs</code> is the chain time used to calculate the average. Timestamps use Unix milliseconds.</p>
          <p>The requested window is 30 minutes. The preceding checkpoint can extend the actual interval to 60 minutes. Read <code>effectiveWindowMs</code> for its length.</p></>,
      },
    ],
  },
  {
    group: "Integration", path: "/docs/sdk", title: "TypeScript SDK",
    description: "Use dwelt-sdk in the browser or with Node.js 22 and later.",
    sections: [
      {
        id: "client", title: "Create a client",
        content: <>
          <Code title="client.ts">{`import { Dwelt } from "dwelt-sdk";

export const dwelt = new Dwelt({
  network: "preprod",
  version: "v1",
  baseUrl: "https://dwelt.trydepth.xyz",
});`}</Code>
          <p>Only <code>network</code> is required. Select <a href="/docs/feeds#composite">v2</a> for composite feeds. Omit the version path from <code>baseUrl</code>.</p>
        </>,
      },
      {
        id: "get-price", title: "getPrice",
        content: <>
          <p>Pass a pair with a slash. The SDK checks the response against the selected feed’s identity and expiry.</p>
          <Code title="read.ts">{`${client}
const feed = await dwelt.getPrice("tMIN/ADA");
if (feed.status === "live") {
  console.log(feed.price, feed.expiresAtMs);
}`}</Code>
          <p><code>price</code> is a decimal string. <code>twap</code> is the scaled integer string for calculations. Keep integer precision with <code>BigInt</code>.</p>
        </>,
      },
      {
        id: "subscribe", title: "subscribe",
        content: <>
          <p>Use a callback for updates and <code>onError</code> for connection failures. Stop with the returned function or an abort signal.</p>
          <Code title="watch.ts">{`${client}
const stop = dwelt.subscribe("tUSDM/ADA", feed => {
  console.log(feed.output, feed.status, feed.price);
}, { onError: console.error, signal: AbortSignal.timeout(60_000) });`}</Code>
          <p>Reconnecting delivers the latest snapshot. Use history to recover observations you missed.</p>
        </>,
      },
      {
        id: "history", title: "getHistory",
        content: <>
          <p>Request 1 to 1,440 observations, oldest first. The default is 100.</p>
          <Code title="history.ts">{`${client}
const history = await dwelt.getHistory("tUSDM/ADA", 100);
console.log(history.status);
for (const point of history.points) {
  console.log(point.confirmedAtMs, point.price);
}`}</Code>
          <p>History can be partial while loading. Start a new chart segment at <code>continuityReset</code> or <code>freshnessGapBefore</code>. Leave null prices blank.</p>
        </>,
      },
    ],
  },
  {
    group: "Integration", path: "/docs/http", title: "HTTP API",
    description: "Read the hosted Preprod API over HTTPS. All endpoints accept GET requests.",
    sections: [
      {
        id: "routes", title: "Endpoints",
        content: <>
          <p>Use <code>{api}</code> as the base URL. Replace <code>v1</code> with <code>v2</code> for composite feeds.</p>
          <table><thead><tr><th>Path</th><th>Response</th></tr></thead>
            <tbody>{[
              ["/v1/feeds", "Native feed registry"], ["/v2/feeds", "Composite feed registry"],
              ["/v1/feeds/tUSDM-ADA", "Current reading"], ["/v1/feeds/tUSDM-ADA/history?limit=100", "Confirmed history"],
              ["/v1/feeds/tUSDM-ADA/stream", "Server-sent events"], ["/health", "Server readiness"],
            ].map(([path, label]) => <tr key={path}><td>{path.endsWith("/stream") ? <code>{path}</code> : <a href={api + path}><code>{path}</code></a>}</td><td>{label}</td></tr>)}</tbody>
          </table>
        </>,
      },
      {
        id: "read", title: "Request a price",
        content: <>
          <Code title="Terminal">{`curl -fsS ${api}/v1/feeds/tUSDM-ADA`}</Code>
          <p>Use the hyphenated pair in URLs. Check <code>status</code> and <code>expiresAtMs</code> before using <code>price</code>. The <code>output</code> field identifies the Cardano transaction hash and output index.</p>
        </>,
      },
      {
        id: "stream", title: "Stream changes",
        content: <>
          <Code title="Terminal">{`curl -N ${api}/v1/feeds/tUSDM-ADA/stream`}</Code>
          <p>Each data event contains a complete reading. Ignore heartbeat comments. Reconnect if the stream closes.</p>
        </>,
      },
      {
        id: "errors", title: "Response codes",
        content: <p>A <code>200</code> can carry a <a href="/docs/status">non-live feed</a>. Check the history limit on <code>400</code>, the pair and version on <code>404</code>, and retry with backoff on <code>503</code>.</p>,
      },
    ],
  },
  {
    group: "Integration", path: "/docs/aiken", title: "Aiken contracts",
    description: "Verify a price inside a Cardano transaction using the feed output as a reference input.",
    sections: [
      {
        id: "reader", title: "Add the reader",
        content: <>
          <p>Copy <a href={repo + "/blob/main/lib/dwelt.ak"}>dwelt.ak</a> into your project’s <code>lib/</code> folder. Use Aiken 1.1.24 and <code>aiken-lang/stdlib</code> v4.0.0.</p>
          <Code title="Terminal">aiken check</Code>
        </>,
      },
      {
        id: "reference", title: "Reference the feed",
        content: <>
          <p>Pin the <a href="/docs/feeds#identity">feed identity</a> in your contract. Find the unspent output holding its NFT at the feed address and add it as a reference input.</p>
          <p>Set finite validity bounds. The last observation must precede or equal the lower bound and be at most six minutes old at the upper bound. If the output changes before submission, resolve it again and rebuild.</p>
        </>,
      },
      {
        id: "read", title: "Value collateral",
        content: <>
          <p>Pass the transaction and the preset to <code>dwelt.read</code>. This function values atomic tUSDM units in lovelace.</p>
          <Code title="collateral.ak">{`use cardano/transaction.{Transaction}
use dwelt

pub fn value_in_lovelace(tx: Transaction, units: Int) -> Int {
  expect units >= 0
  let reading = dwelt.read(tx, dwelt.preprod_tusdm)
  units * reading.twap / dwelt.scale
}`}</Code>
          <p>Use <code>dwelt.preprod_tmin</code> for tMIN. Composite presets end in <code>_v2</code>. Apply your own depth and window limits before using the result.</p>
        </>,
      },
      {
        id: "verify", title: "Verify a transaction",
        content: <p>Open this <a href="https://preprod.cardanoscan.io/transaction/cf3e06129c2fb4849131450b1675d3cebc5c38d8eb980a0d297eefeac02558c2">Preprod loan</a> on Cardanoscan. Under <strong>Reference Inputs</strong>, compare the address with the <a href="/docs/feeds#native">tUSDM/ADA feed</a>.</p>,
      },
    ],
  },
  {
    group: "Self-hosting", path: "/docs/self-host", title: "Run the API",
    description: "Serve the same Preprod feeds from your own Cardano provider. The read-only API needs no signing wallet.",
    sections: [
      {
        id: "build", title: "Build Dwelt",
        content: <>
          <p>Install <a href="https://just.systems/">just</a>, <a href="https://aiken-lang.org/">Aiken 1.1.24</a> and Node.js 22.12 or later with npm.</p>
          <Code title="Terminal">{`git clone ${repo}.git
cd dwelt
just build-on-chain
cp -n off-chain/.env.example .env`}</Code>
        </>,
      },
      {
        id: "provider", title: "Configure a provider",
        content: <>
          <p>In the root <code>.env</code>, set <code>CARDANO_NETWORK=preprod</code> and one Preprod credential. Use <code>DEMETER_API_KEY</code> for Demeter or <code>BLOCKFROST_PROJECT_ID</code> for Blockfrost.</p>
          <p>Keep credentials on the server. Leave <code>MNEMONIC</code> and <code>INDEXER_URL</code> empty.</p>
        </>,
      },
      {
        id: "start", title: "Start the server",
        content: <>
          <p>Run from the repository root. The API listens on <code>127.0.0.1:8790</code> by default.</p>
          <Code title="Terminal">just -f off-chain/Justfile api</Code>
          <p>In another terminal, check readiness and request a price.</p>
          <Code title="Terminal">{`curl -fsS http://127.0.0.1:8790/health
curl -fsS http://127.0.0.1:8790/v1/feeds/tUSDM-ADA`}</Code>
          <p>The health check can return <code>503</code> during startup. Once ready, check the <a href="/docs/status">status of each feed</a> separately.</p>
        </>,
      },
      {
        id: "connect", title: "Connect the SDK",
        content: <>
          <Code title="local.ts">{`import { Dwelt } from "dwelt-sdk";

const dwelt = new Dwelt({
  network: "preprod",
  baseUrl: "http://127.0.0.1:8790",
});
const feed = await dwelt.getPrice("tUSDM/ADA");
console.log(feed.status, feed.price);`}</Code>
          <p>For remote clients, use HTTPS, disable proxy buffering for streams and set the read timeout above 30 seconds.</p>
          <p>To use your server in the lending demo, start the frontend with its API URL.</p>
          <Code title="Terminal">VITE_DWELT_API_URL=http://127.0.0.1:8790 just frontend</Code>
        </>,
      },
      {
        id: "docker", title: "Run with Docker",
        content: <>
          <p>To persist history in a Docker volume, stop the local server and start the API service from the repository root.</p>
          <Code title="Terminal">{`just build-off-chain
docker compose --env-file .env -f off-chain/compose.yaml up --build -d --no-deps api`}</Code>
        </>,
      },
    ],
  },
];
