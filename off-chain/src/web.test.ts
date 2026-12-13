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
  await writeFile(join(directory, "assets/app.js.map"), "private");
  server = webServer(directory, "https://dwelt.trydepth.xyz");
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
  for (const path of ["/", "/feeds?pair=tusdm-ada", "/demo/", "/demo?pair=usdcx-ada-v2"]) {
    const res = await fetch(base + path);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toContain("Dwelt");
  }
  const asset = await fetch(base + "/assets/app.js");
  expect(asset.headers.get("content-type")).toBe("text/javascript");
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(await asset.text()).toBe("export {}");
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
