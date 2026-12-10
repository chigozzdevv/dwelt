// Publishes (or clears) the Yaci devnet connection details in the project's
// shared ../.env, so off-chain/devnet consumers find them at the standard
// keys defined by the cardano-init interface contract.
//
//   node scripts/set-env.mjs            # write the devnet connection details
//   node scripts/set-env.mjs --clear    # blank them out again (used by `clean`)
//
// Updating the devnet keys leaves unrelated configuration in place.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This script lives at devnet/scripts/; the project root is two levels up.
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const envPath = resolve(projectRoot, ".env");

const clear = process.argv.includes("--clear");

// Standard local Yaci DevKit endpoints (see ./README.md and the devkit docs).
// INDEXER_URL / INDEXER_PORT are the contract's connection keys; YACI_ADMIN_URL
// is an extra key Yaci adds for its faucet/topup admin API.
const SET = {
  INDEXER_URL: "http://localhost:8080/api/v1/",
  INDEXER_PORT: "8080",
  YACI_ADMIN_URL: "http://localhost:10000",
};

const original = existsSync(envPath) ? readFileSync(envPath, "utf-8") : "";
const newline = original.includes("\r\n") ? "\r\n" : "\n";
const lines = original.length > 0 ? original.split(/\r?\n/) : [];
if (lines.at(-1) === "") lines.pop();

const pending = new Set(clear ? [] : Object.keys(SET));
const publishedLines = new Set(Object.entries(SET).map(([key, value]) => `${key}=${value}`));
const updated = [];

for (const line of lines) {
  if (clear) {
    if (!publishedLines.has(line)) updated.push(line);
    continue;
  }
  const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
  if (!Object.hasOwn(SET, key)) updated.push(line);
  else if (pending.delete(key)) updated.push(`${key}=${SET[key]}`);
}
for (const key of pending) updated.push(`${key}=${SET[key]}`);

const text = clear && updated.length === lines.length
  ? original
  : updated.length > 0 ? `${updated.join(newline)}${newline}` : "";
if (text !== original) {
  const tempPath = `${envPath}.dwelt-${randomUUID()}`;
  try {
    writeFileSync(tempPath, text, { flag: "wx", mode: 0o600 });
    renameSync(tempPath, envPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

if (clear) {
  if (text !== original) console.log(`Cleared Yaci connection details from ${envPath}`);
} else {
  console.log(`Wrote Yaci connection details to ${envPath}:`);
  for (const [k, v] of Object.entries(SET)) console.log(`  ${k}=${v}`);
}
