import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { defineConfig, type Connect } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { isMarketInterval, marketCandleCache } from "../src/market-history.js";
import { loadActiveDeployment, loadDeployment, publicProvider } from "../src/node.js";

const root = new URL("./", import.meta.url);
const chainPrefix = "/api/demo/chain/";
const candlesPath = "/api/demo/market-candles";
const readMarketCandles = marketCandleCache();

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
  if (indexer) return { network: "devnet", kind: "yaci", url: indexer, key: undefined };

  const network = env.CARDANO_NETWORK?.trim() || "preview";
  if (network !== "preprod" && network !== "preview") throw new Error("Select Preprod or Preview for the demo.");
  const provider = publicProvider(network, env);
  return { network, kind: "blockfrost", url: provider?.url, key: provider?.projectId };
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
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
  if (path.pathname !== "/api/demo/config" && path.pathname !== candlesPath &&
      !path.pathname.startsWith(chainPrefix)) return next();

  void (async () => {
    if (path.pathname === candlesPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for market candles." });
      }
      const requested = path.searchParams.getAll("interval");
      const interval = Number(requested[0]);
      if (requested.length !== 1 || String(interval) !== requested[0] || !isMarketInterval(interval)) {
        return json(res, 400, { message: "Choose a candle interval of 60, 300, 900 or 3600 seconds." });
      }
      try {
        return json(res, 200, await readMarketCandles(interval));
      } catch {
        return json(res, 503, { message: "Coinbase ADA/USD chart data is temporarily unavailable." });
      }
    }
    const active = connection();
    if (path.pathname === "/api/demo/config" && req.method === "GET") {
      const selected = path.searchParams.get("market") === "pool"
        ? loadDeployment(fileURLToPath(new URL("../deployment.json", root)))
        : loadActiveDeployment(active.network, fileURLToPath(new URL("../", root)));
      return json(res, 200, {
        network: active.network, kind: active.kind, connected: Boolean(active.url),
        deployment: selected,
      });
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
    configureServer(server) { server.middlewares.use(demoApi); },
    configurePreviewServer(server) { server.middlewares.use(demoApi); },
  }],
});
