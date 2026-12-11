import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { defineConfig, type Connect } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { dweltHistoryCache } from "../src/chart-history.js";
import { resolveDevnetNetwork } from "../src/ledger.js";
import { createProvider, loadActiveDeployment, loadDeployment, publicProvider } from "../src/node.js";
import { isDirectMarket } from "../src/oracle.js";

const root = new URL("./", import.meta.url);
const chainPrefix = "/api/demo/chain/";
const historyPath = "/api/demo/dwelt-history";
const deploymentFolder = fileURLToPath(new URL("../", root));
let chartHistory: { identity: string; read: ReturnType<typeof dweltHistoryCache> } | undefined;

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
  if (indexer) return { network: "devnet", kind: "yaci", url: indexer, key: undefined } as const;

  const network = env.CARDANO_NETWORK?.trim() || "preview";
  if (network !== "preprod" && network !== "preview") throw new Error("Select Preprod or Preview for the demo.");
  const provider = publicProvider(network, env);
  return { network, kind: "blockfrost", url: provider?.url, key: provider?.projectId } as const;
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
  if (path.pathname !== "/api/demo/config" && path.pathname !== historyPath &&
      !path.pathname.startsWith(chainPrefix)) return next();

  void (async () => {
    const active = connection();
    if (path.pathname === historyPath) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return json(res, 405, { message: "Use GET for Dwelt history." });
      }
      if (path.search) return json(res, 400, { message: "Dwelt history uses the active market." });
      const deployment = loadActiveDeployment(active.network, deploymentFolder);
      if (!active.url || !deployment || !isDirectMarket(deployment)) {
        return json(res, 503, { message: "The active ADA/USD Dwelt history is unavailable." });
      }
      const identity = JSON.stringify([active, deployment.feed]);
      if (chartHistory?.identity !== identity) {
        const config = { kind: active.kind, url: active.url, projectId: active.key };
        const read = dweltHistoryCache(async () => {
          const provider = createProvider(config);
          const transport = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
          if (transport?.defaults) transport.defaults.timeout = 8_000;
          const network = active.network === "devnet" ? await resolveDevnetNetwork(provider) : active.network;
          return { provider, network, deployment };
        }, active.network);
        chartHistory = { identity, read };
      }
      try {
        return json(res, 200, await chartHistory.read());
      } catch {
        return json(res, 503, { message: "The active ADA/USD Dwelt history could not be verified." });
      }
    }
    if (path.pathname === "/api/demo/config" && req.method === "GET") {
      const selected = path.searchParams.get("market") === "pool"
        ? loadDeployment(fileURLToPath(new URL("../deployment.json", root)))
        : loadActiveDeployment(active.network, deploymentFolder);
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
