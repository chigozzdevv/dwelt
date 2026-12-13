import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { webServer } from "./web.js";

let directory: string;
let server: ReturnType<typeof webServer>;
let base: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "dwelt-client-"));
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "index.html"), "<title>Dwelt</title>");
  await writeFile(join(directory, "assets/app.js"), "export {}");
  await writeFile(join(directory, "assets/demo-cover.webp"), "cover");
  await writeFile(join(directory, "assets/app.js.map"), "private");
  server = webServer(directory, ["https://dwelt.trydepth.xyz", "https://dwelt.web.app"]);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP listener.");
  base = "http://127.0.0.1:" + address.port;
});

afterAll(async () => {
  server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("serves the same app for every public entry point and keeps hashed assets cacheable", async () => {
  for (const path of ["/", "/feeds?pair=tusdm-ada", "/demo/", "/demo?pair=usdcx-ada-v2", "/docs", "/docs/self-host/"]) {
    const res = await fetch(base + path);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toContain("Dwelt");
  }
  const asset = await fetch(base + "/assets/app.js");
  expect(asset.headers.get("content-type")).toBe("text/javascript");
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(await asset.text()).toBe("export {}");
  const cover = await fetch(base + "/assets/demo-cover.webp");
  expect(cover.headers.get("content-type")).toBe("image/webp");
  expect(cover.headers.get("cache-control")).toContain("immutable");
  expect(await cover.text()).toBe("cover");
});

it("limits public routes and rejects cross-site wallet requests before contacting a provider", async () => {
  for (const path of ["/.env", "/api.js", "/assets/app.js.map", "/api/demo/chain/unknown", "/v1/feeds"]) {
    expect((await fetch(base + path)).status).toBe(404);
  }
  expect((await fetch(base + "/api/demo/chain/tx/submit", {
    method: "POST", headers: { origin: "https://example.org" },
  })).status).toBe(403);
  expect((await fetch(base + "/api/demo/lending-config?pair=unknown")).status).toBe(400);
});

it("allows the hosted frontend to read markets and preflight wallet requests", async () => {
  const origin = "https://dwelt.web.app";
  const url = base + "/api/demo/chain/tx/submit";
  const read = await fetch(base + "/api/demo/lending-config?pair=unknown", { headers: { origin } });
  expect(read.status).toBe(400);
  expect(read.headers.get("access-control-allow-origin")).toBe(origin);
  expect(read.headers.get("vary")).toContain("Origin");
  const preflight = await fetch(url, {
    method: "OPTIONS",
    headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
  expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
  expect(preflight.headers.get("access-control-allow-headers")).toMatch(/content-type/i);
  expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);
  for (const method of ["GET", "OPTIONS", "POST"]) {
    const response = await fetch(url, { method, headers: { origin: origin + ".example.com" } });
    expect(response.status).toBe(403);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
  }
  expect((await fetch(url, { method: "POST" })).status).toBe(403);
});
