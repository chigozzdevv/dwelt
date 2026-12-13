import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(projectRoot, ".env");
const blueprintPath = resolve(projectRoot, "blueprint", "plutus.json");

function pass(msg) {
  console.log(`✓ ${msg}`);
}

function skip(msg) {
  console.log(`• ${msg}`);
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
const indexerUrl = (process.env.INDEXER_URL ?? fileEnv.INDEXER_URL ?? "").trim();

const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (!indexerUrl) {
  if (requireDevnet) {
    fail("No INDEXER_URL, but CARDANO_INIT_REQUIRE_DEVNET is set — a live devnet was required.");
  }
  skip("No INDEXER_URL in ../.env — no local devnet configured.");
  console.log("  Start one with:  just dev   (writes INDEXER_URL into ../.env)");
  console.log("  Skipping the devnet integration test.");
  process.exit(0);
}

const base = indexerUrl.endsWith("/") ? indexerUrl : `${indexerUrl}/`;

async function getJson(path) {
  const url = `${base}${path}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) fail(`GET ${path} returned HTTP ${res.status}`);
      return res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3_000));
    }
  }
  if (requireDevnet) {
    fail(`Devnet required (CARDANO_INIT_REQUIRE_DEVNET) but ${path} is unreachable (${lastErr?.code ?? lastErr?.name ?? "error"}).`);
  }
  skip(`Devnet path ${path} is not reachable (${lastErr?.code ?? lastErr?.name ?? "error"}).`);
  console.log("  `just test` starts a devnet automatically; or run one with `just dev`.");
  console.log("  Skipping the devnet integration test.");
  process.exit(0);
}

async function main() {
  console.log("Testing Yaci devnet.");

  // Epoch endpoints can return 404 before the first epoch ends.
  const block = await getJson("blocks/latest");
  if (!/^[\da-f]{64}$/i.test(block?.hash) ||
      !Number.isSafeInteger(block.slot) || block.slot < 0 ||
      !Number.isSafeInteger(block.height) || block.height < 0) {
    fail(`Latest block missing expected fields: ${JSON.stringify(block).slice(0, 200)}`);
  }
  pass(`Indexer serving the chain (latest block: hash=${block.hash}, height=${block.height}, slot=${block.slot}).`);

  if (existsSync(blueprintPath)) {
    let blueprint;
    try {
      blueprint = JSON.parse(readFileSync(blueprintPath, "utf-8"));
    } catch (err) {
      fail(`../blueprint/plutus.json is not valid JSON: ${err.message}`);
    }
    const validators = Array.isArray(blueprint.validators) ? blueprint.validators : [];
    if (validators.length === 0) {
      fail("../blueprint/plutus.json has no validators.");
    }
    pass(`Blueprint loaded: ${validators.length} validator(s) ready to deploy against the devnet.`);
  } else {
    skip("No ../blueprint/plutus.json yet — build the on-chain component to deploy against the devnet.");
  }

  console.log("\nDevnet integration smoke test passed.");
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
