import { readFileSync, readdirSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBundledBlueprint } from "./blueprint.js";
import { demoApi, startDemo } from "./demo-api.js";

const types = new Map([
  ["js", "text/javascript"],
  ["css", "text/css"],
  ["woff2", "font/woff2"],
  ["webp", "image/webp"],
]);

function stop(res: ServerResponse, status: number) {
  res.writeHead(status, { "Cache-Control": "no-store" });
  res.end();
}

export function webServer(directory: string, origins: string[]) {
  const allowed = new Set(origins.map(value => {
    const url = new URL(value);
    if (url.origin !== value || !["https:", "http:"].includes(url.protocol)) throw new Error("Invalid Dwelt origin");
    return value;
  }));
  const index = readFileSync(join(directory, "index.html"));
  const assets = new Map<string, { body: Buffer; mime: string }>();
  for (const file of readdirSync(join(directory, "assets"))) {
    const mime = types.get(file.split(".").pop()!);
    if (mime) assets.set("/assets/" + file, { body: readFileSync(join(directory, "assets", file)), mime });
  }

  let reset = 0;
  let remaining = 0;
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    res.setHeader("Referrer-Policy", "same-origin");
    const url = req.url ?? "/";
    if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\")) return stop(res, 400);
    const path = url.split("?")[0];
    if (path.startsWith("/api/")) {
      const origin = req.headers.origin;
      res.setHeader("Vary", "Origin");
      if (origin !== undefined) {
        if (!allowed.has(origin)) return stop(res, 403);
        res.setHeader("Access-Control-Allow-Origin", origin);
      } else if (req.headers["sec-fetch-site"] === "cross-site" || req.method !== "GET") {
        return stop(res, 403);
      }
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Max-Age", "600");
        return stop(res, 204);
      }
      if (path.startsWith("/api/demo/chain/")) {
        const now = Date.now();
        if (now >= reset) { reset = now + 1_000; remaining = 10; }
        if (remaining-- <= 0) return stop(res, 429);
      }
      return demoApi(req, res, () => stop(res, 404));
    }
    if (req.method !== "GET" && req.method !== "HEAD") return stop(res, 405);
    const asset = assets.get(path);
    if (!asset && !/^\/(?:(?:demo|feeds|docs(?:\/[a-z-]+)?)\/?)?$/.test(path)) return stop(res, 404);
    const body = asset?.body ?? index;
    res.writeHead(200, {
      "Content-Type": asset?.mime ?? "text/html; charset=utf-8",
      "Content-Length": body.byteLength,
      "Cache-Control": asset ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  server.maxConnections = 512;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.CARDANO_NETWORK !== "preprod" || process.env.INDEXER_URL || !hasBundledBlueprint()) {
    throw new Error("The hosted demo requires Preprod and a bundled blueprint.");
  }
  const origins = (process.env.DWELT_ORIGIN ?? "https://dwelt.trydepth.xyz").split(",").map(value => value.trim());
  const server = webServer(fileURLToPath(new URL("./client/", import.meta.url)), origins);
  server.once("close", startDemo(tmpdir()));
  const shutdown = () => server.close();
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.listen(Number(process.env.PORT || 8791), process.env.HOST || "127.0.0.1");
}
