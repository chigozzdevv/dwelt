import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { clearAdaDelivery, recordAdaDelivery, restoreAdaDelivery } from "./ada-delivery.js";
import { chainTime, hasAsset, type MarketInput, outRef } from "./ledger.js";
import { bootstrapLending, DweltLending, LENDING_RISK, parseLendingDeployment, quoteLiquidation,
  type LendingSignedQuote } from "./lending.js";
import { createProvider, createWalletFromEnv, type DweltEnv, providerError, resolveNetwork, submitConfirmed } from "./node.js";
import type { NativeFeedDeployment } from "./oracle.js";

const LOCAL_MANIFEST = "lending-pool.json";
const PUBLIC_MANIFEST = "../deployments/preprod-lending.json";
const KEEPER_PENDING = "lending-keeper-pending.json";
const KEEPER_INTERVAL = 30_000;
const PENDING_INTERVAL = 5_000;
export const lendingCommands = ["lending-init", "lending-status", "lending-supply", "lending-withdraw", "lending-borrow",
  "lending-repay", "lending-top-up", "lending-withdraw-collateral", "lending-liquidate", "lending-keeper"] as const;
export type LendingCommand = typeof lendingCommands[number];

function show(value: unknown, pretty = true) {
  console.log(JSON.stringify(value, (_, member: unknown) => typeof member === "bigint" ? member.toString() : member, pretty ? 2 : undefined));
}

function whole(value: string | undefined, label: string, minimum = 1n): bigint {
  if (!value || !/^\d+$/.test(value) || BigInt(value) < minimum) {
    throw new Error(`${label} must be a whole number of at least ${minimum}.`);
  }
  return BigInt(value);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function signedQuote(path: string): LendingSignedQuote {
  const report = readJson(path) as Record<string, unknown> | null;
  if (!report || ![report.price, report.observedAtMs, report.expiresAtMs].every(
    value => typeof value === "string" && /^\d+$/.test(value),
  ) || typeof report.signature !== "string" || !/^[a-f0-9]{128}$/.test(report.signature)) {
    throw new Error("The signed quote needs decimal-string price, observedAtMs and expiresAtMs, and a hex Ed25519 signature.");
  }
  return { price: BigInt(report.price as string), observedAtMs: BigInt(report.observedAtMs as string),
    expiresAtMs: BigInt(report.expiresAtMs as string), signature: report.signature };
}

function defaultManifest(env: DweltEnv): string {
  const network = env.provider.kind === "yaci" ? "devnet" : env.network;
  if (existsSync(LOCAL_MANIFEST) && parseLendingDeployment(readJson(LOCAL_MANIFEST)).network === network) return LOCAL_MANIFEST;
  return network === "preprod" ? PUBLIC_MANIFEST : LOCAL_MANIFEST;
}

function manifestArgument(args: string[]) {
  const index = args.indexOf("--manifest");
  if (index < 0) return undefined;
  const [path] = args.splice(index, 2).slice(1);
  if (!path || path.startsWith("--") || args.includes("--manifest")) throw new Error("Supply one path after --manifest.");
  return path;
}

function identity(market: DweltLending, manifest: string) {
  return { network: market.deployment.network, manifest, address: market.address, policyId: market.policyId,
    poolUnit: market.poolUnit, collateralUnit: market.collateralUnit, feedPolicy: market.oracle.policyId,
    feedName: market.deployment.feed.feedName, risk: LENDING_RISK };
}

async function initialize(env: DweltEnv, feedPath: string | undefined, path: string) {
  const pendingPath = `${path}.pending.json`;
  const context = await createWalletFromEnv(env);
  const input = { ...context, network: await resolveNetwork(env, context.provider) };
  const { provider } = input;
  let market: DweltLending;
  let built;
  if (existsSync(path)) {
    market = new DweltLending({ ...input, deployment: parseLendingDeployment(readJson(path)) });
  } else {
    if (!feedPath) throw new Error("Usage: lending-init <native-feed.json> [lending-manifest.json]");
    if (existsSync(pendingPath)) throw new Error("The signed bootstrap needs its original lending manifest.");
    const launched = await bootstrapLending(input, readJson(feedPath) as NativeFeedDeployment);
    market = new DweltLending({ ...input, deployment: launched.deployment });
    await market.oracle.current();
    built = launched.built;
    writeFileSync(path, `${JSON.stringify(launched.deployment, null, 2)}\n`, { flag: "wx", flush: true });
  }

  const [pending, current] = await Promise.all([
    restoreAdaDelivery(input, market.poolUnit, pendingPath), market.findPool(),
  ]);
  if (current) {
    if (pending) clearAdaDelivery(pendingPath);
    show({ ...identity(market, path), poolOutRef: outRef(current.utxo) });
    return;
  }
  const delivery = pending ?? await recordAdaDelivery(built ?? await market.bootstrap(), market.poolUnit, pendingPath);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const [pool, tip] = await Promise.all([market.findPool(), chainTime(provider)]).catch(error => {
      console.error(providerError(error));
      return [undefined, 0] as const;
    });
    if (pool) {
      clearAdaDelivery(pendingPath);
      show({ ...identity(market, path), txHash: delivery.txHash, poolOutRef: outRef(pool.utxo) });
      return;
    }
    if (tip > 0) {
      const status = await delivery.check(tip);
      if (status.state === "expired") {
        clearAdaDelivery(pendingPath);
        throw new Error(`Bootstrap ${delivery.txHash} expired. Re-run lending-init with the saved manifest to retry its seed.`);
      }
    }
    await sleep(2_000);
  }
  throw new Error(`Bootstrap ${delivery.txHash} is awaiting confirmation. Re-run lending-init with the same manifest to resume.`);
}

type Delivery = NonNullable<Awaited<ReturnType<typeof restoreAdaDelivery>>>;
type ArchiveProvider = Pick<MarketInput["provider"], "fetchTxInfo" | "fetchUTxOs" | "get">;

function missingTransaction(error: unknown): boolean {
  while (typeof error === "string") {
    try { error = JSON.parse(error) as unknown; } catch { return false; }
  }
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
}

export async function checkLendingDelivery(provider: ArchiveProvider, market: Pick<DweltLending, "address" | "poolUnit">,
  delivery: Delivery, canSubmit: () => Promise<boolean>) {
  const [tip, tx] = await Promise.all([chainTime(provider), provider.fetchTxInfo(delivery.txHash).catch(error => {
    if (missingTransaction(error)) return undefined;
    throw error;
  })]);
  if (tx) {
    if (tx.hash !== delivery.txHash) throw new Error("The indexer returned a different liquidation transaction.");
    if (tx.validContract === false) return { state: "failed" as const };
    const outputs = await provider.fetchUTxOs(delivery.txHash);
    if (!outputs.some(utxo => utxo.input.txHash === delivery.txHash && utxo.output.address === market.address &&
      hasAsset(utxo, market.poolUnit))) {
      throw new Error("The indexed liquidation does not show the expected pool output.");
    }
    return delivery.check(tip, delivery.txHash);
  }
  // A paused feed can still have valid signed bytes. Observe their expiry without resubmitting them.
  return delivery.check(tip, undefined, await canSubmit() ? Date.now() : Infinity);
}

function keeperError(error: unknown) {
  return providerError(error).replace(/\b[0-9a-f]{512,}\b/gi, "[redacted]").slice(0, 360);
}

async function runKeeper(input: MarketInput, market: DweltLending, manifest: string) {
  const { provider } = input;
  const { maxStalenessMs } = market.deployment.feed;
  const log = (event: string, data = {}) => show({ event, at: new Date().toISOString(), ...data }, false);
  let pending = await restoreAdaDelivery(input, market.poolUnit, KEEPER_PENDING);
  let lastStatus = "";
  let retry = KEEPER_INTERVAL;
  function status(state: string, data = {}) {
    if (state !== lastStatus) log("lending-keeper-status", { state, ...data });
    lastStatus = state;
  }
  async function livePrice() {
    const reading = await market.readPrice();
    if (reading.status === "live" && BigInt(Date.now()) - reading.lastObservationMs > BigInt(maxStalenessMs)) {
      return { status: "stale" as const, twap: null };
    }
    return reading;
  }

  log("lending-keeper-started", { ...identity(market, manifest), pollSeconds: KEEPER_INTERVAL / 1_000,
    pendingTxHash: pending?.txHash });
  for (;;) {
    let delay = KEEPER_INTERVAL;
    try {
      pending ??= await restoreAdaDelivery(input, market.poolUnit, KEEPER_PENDING);
      if (pending) {
        const result = await checkLendingDelivery(provider, market, pending, async () => {
          const reading = await livePrice();
          if (reading.status !== "live") status(`feed-${reading.status}`, { txHash: pending?.txHash });
          return reading.status === "live" && !!reading.twap;
        });
        if (result.state === "pending") {
          delay = PENDING_INTERVAL;
          if (result.deliveryError) status("submission-retry", { txHash: pending.txHash, message: keeperError(result.deliveryError) });
        } else {
          log("lending-liquidation-finalized", { state: result.state, txHash: pending.txHash });
          clearAdaDelivery(KEEPER_PENDING);
          pending = undefined;
        }
      } else {
        const reading = await livePrice();
        if (reading.status !== "live" || !reading.twap) {
          status(`feed-${reading.status}`);
        } else {
          const mark = reading.twap;
          const { loans } = await market.snapshot();
          const eligible = loans.map(loan => ({ id: loan.id, ...quoteLiquidation(loan, mark) })).filter(quote => quote.eligible);
          if (!eligible.length) {
            status("ready", { loans: loans.length });
          } else {
            const wallet = await market.walletBalances();
            const next = eligible.reduce((best, quote) => quote.recovery < best.recovery ? quote : best);
            if (next.recovery >= wallet.lovelace) {
              status("low-funds", { walletLovelace: wallet.lovelace, minimumRecovery: next.recovery });
            } else {
              // The builder checks the exact fee, minimum output ADA and separate Plutus collateral.
              const built = await market.liquidate(next.id).catch(error => {
                if (error?.code !== "INSUFFICIENT_FUNDS" && error?.code !== "INSUFFICIENT_COLLATERAL") throw error;
                status("low-funds", { walletLovelace: wallet.lovelace, minimumRecovery: next.recovery, code: error.code });
                return undefined;
              });
              if (built) {
                pending = await recordAdaDelivery(built, market.poolUnit, KEEPER_PENDING);
                log("lending-liquidation-staged", { loanId: next.id, txHash: pending.txHash, fee: built.fee });
                lastStatus = "";
                delay = 0;
              }
            }
          }
        }
      }
      retry = KEEPER_INTERVAL;
    } catch (error) {
      delay = retry;
      retry = Math.min(retry * 2, 2 * 60_000);
      lastStatus = "";
      log("lending-keeper-error", { txHash: pending?.txHash, retrySeconds: delay / 1_000, message: keeperError(error) });
    }
    await sleep(delay);
  }
}

export async function runLendingCommand(command: LendingCommand, args: string[], env: DweltEnv) {
  const custom = manifestArgument(args);
  if (command === "lending-init") {
    await initialize(env, args[0], custom ?? args[1] ?? LOCAL_MANIFEST);
    return;
  }

  const path = custom ?? (command === "lending-status" ? args[0] : undefined) ?? defaultManifest(env);
  if (!existsSync(path)) throw new Error(`No lending deployment at ${path}. Run lending-init on this network first.`);
  const deployment = parseLendingDeployment(readJson(path));
  const context = command === "lending-status" ? { provider: createProvider(env.provider) } : await createWalletFromEnv(env);
  const { provider } = context;
  const input = { ...context, network: await resolveNetwork(env, provider) };
  const market = new DweltLending({ ...input, deployment });
  if (command === "lending-keeper") {
    if (args.length) throw new Error("Usage: lending-keeper [--manifest <path>]");
    await runKeeper(input, market, path);
    return;
  }
  if (command === "lending-status") {
    const [snapshot, mark] = await Promise.all([market.snapshot(), market.readPrice().then(
      price => ({ price }), error => ({ priceError: providerError(error) }),
    )]);
    show({ ...identity(market, path), ...snapshot, ...mark });
    return;
  }

  const id = () => whole(args[0], "Receipt or loan ID", 0n);
  const amount = (index: number, label: string) => whole(args[index], label);
  const build = {
    "lending-supply": () => market.supply(amount(0, "Lovelace")),
    "lending-withdraw": () => market.withdraw(id(), amount(1, "Shares")),
    "lending-borrow": () => market.borrow(amount(0, "Debt lovelace"), amount(1, "Collateral atoms")),
    "lending-repay": () => market.repay(id(), amount(1, "Lovelace")),
    "lending-top-up": () => market.adjustCollateral(id(), amount(1, "Collateral atoms")),
    "lending-withdraw-collateral": () => market.adjustCollateral(id(), -amount(1, "Collateral atoms")),
    "lending-liquidate": () => market.liquidate(id(), args[1] ? signedQuote(args[1]) : undefined),
  }[command];
  show({ ...identity(market, path), txHash: await submitConfirmed(provider, await build(), "pool") });
}
