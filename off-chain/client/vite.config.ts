import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { demoApi, startDemo } from "../src/demo-api.js";

const root = new URL("./", import.meta.url);

export default defineConfig({
  root: fileURLToPath(root),
  build: { outDir: "../dist/client", emptyOutDir: true },
  plugins: [nodePolyfills({ include: ["buffer", "crypto", "events", "process", "stream", "string_decoder", "util"] }), {
    name: "dwelt-demo",
    configureServer(server) {
      server.middlewares.use(demoApi);
      server.httpServer?.once("close", startDemo(server.config.cacheDir));
    },
    configurePreviewServer(server) {
      server.middlewares.use(demoApi);
      server.httpServer.once("close", startDemo(server.config.cacheDir));
    },
  }],
});
