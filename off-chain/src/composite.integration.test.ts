import { existsSync } from "node:fs";
import { config as dotenv } from "dotenv";
import {
  deserializeAddress, mConStr0, mConStr1, MeshWallet, mint, output, resolveNativeScriptAddress,
  resolveNativeScriptHash, spend, TxBuilder, YaciProvider,
} from "@meshsdk/core";
import { expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { bootstrapLending, DweltLending } from "./lending.js";
import { resolveDevnetNetwork } from "./ledger.js";
import { submitConfirmed, topupOnDevnet, waitUntil } from "./node.js";
import { buildFeedReference, DweltOracle, registerNativeFeed } from "./oracle.js";
import { ADA, assetData, PRICE_SCALE } from "./pool.js";
import { FIXTURE_PARAMS, launchSettings } from "./settings.js";

if (existsSync("../.env")) dotenv({ path: "../.env", override: false });
const indexer = process.env.INDEXER_URL?.trim();
const admin = process.env.YACI_ADMIN_URL?.trim();
const canRun = Boolean(indexer && admin && hasBundledBlueprint());
if (process.env.CARDANO_INIT_REQUIRE_DEVNET && !canRun) throw new Error("Composite ledger test requires Yaci and a blueprint.");

it.runIf(canRun)("tracks three pool formats through quorum, a divergent source and loss of agreement", async () => {
  const provider = new YaciProvider(indexer!, admin!);
  const network = await resolveDevnetNetwork(provider);
  const words = MeshWallet.brew();
  if (!Array.isArray(words)) throw new Error("Expected devnet mnemonic words.");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider,
    key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10");
  await topupOnDevnet(provider, address, "10000");
  const input = { wallet, provider, network };
  const settings = await launchSettings({ ...input, params: FIXTURE_PARAMS });
  await submitConfirmed(provider, settings.built);
  const key = deserializeAddress(address).pubKeyHash;
  const script = { type: "sig" as const, keyHash: key };
  const poolAddress = resolveNativeScriptAddress(script, 0);
  const hash = resolveNativeScriptHash(script);
  const base = { policyId: hash, tokenName: "01" };
  const source = (authName: string, lpName: string | null) => ({
    poolScriptHash: hash, authPolicy: hash, authName, lpName, base, quote: ADA,
  });
  const id = "ab".repeat(28);
  const minswap = source("4d5350", "cd".repeat(32));
  const sundae = source("000de140" + id, null);
  const rapid = source("50", "ef".repeat(32));
  const assets = { [base.tokenName]: 5_000_000_000n, [minswap.authName]: 1n, [minswap.lpName!]: 500n,
    [sundae.authName]: 1n, [rapid.authName]: 1n, [rapid.lpName!]: 500n };
  async function publish(amounts: bigint[]) {
    const previous = await provider.fetchAddressUTxOs(poolAddress);
    const pools = [minswap, sundae, rapid].map((pool, i) => {
      const ada = amounts[i];
      const tokens = 2_000_000_000n - ada;
      const data = [
        mConStr0([mConStr0([mConStr0([key])]), assetData(ADA), assetData(base), 500, ada, tokens, 30, 30, mConStr1([]), mConStr0([])]),
        mConStr0([id, [["", ""], [hash, base.tokenName]], 500, 30, 30, mConStr1([]), 0, 3_000_000]),
        mConStr0(["", "", hash, base.tokenName, 1_000_000, 100, mConStr0([]), hash, "aa", 1, 1, 30, 30, 10_000, rapid.lpName!]),
      ][i];
      const value: Record<string, bigint> = { lovelace: ada + 3_000_000n, [hash + pool.authName]: 1n,
        [hash + base.tokenName]: tokens + (i === 2 ? 100n : 0n) };
      if (pool.lpName) value[hash + pool.lpName] = 500n;
      return output({ address: poolAddress, value, datum: { type: "inline", data } });
    });
    const tx = await new TxBuilder(input).build([
      ...(previous.length ? previous.map(utxo => spend.native({ utxo, script })) : [mint.native({ script, assets })]),
      ...pools,
    ], { payer: wallet, canSelect: candidate => !candidate.script });
    await submitConfirmed(provider, tx);
  }
  const start = 1_000_000_000n;
  await publish([start, start, start]);
  const limits = { minDepth: 100_000_000, maxIdleMs: 600_000, minChangeBps: 5 };
  const registered = await registerNativeFeed(input, {
    settings: settings.deployment, baseSymbol: "TEST", baseDecimals: 6, source: minswap, poolAddress,
    windowMs: 12_000, warmup: 2, maxStalenessMs: 120_000,
    aggregation: { primary: { ...limits, protocol: "minswap-v2" }, quorum: 2, maxSpreadBps: 100, additional: [
      { ...limits, protocol: "sundae-v3", source: sundae, poolAddress },
      { ...limits, protocol: "wingriders-rapid", source: rapid, poolAddress },
    ] },
  });
  await submitConfirmed(provider, registered.built);
  const oracle = new DweltOracle({ ...input, deployment: registered.deployment });
  expect((await oracle.read()).status).toBe("suspended");
  const launched = await bootstrapLending(input, registered.deployment);
  await submitConfirmed(provider, launched.built);
  const lender = new DweltLending({ ...input, deployment: launched.deployment });
  await submitConfirmed(provider, await lender.supply(100_000_000n));
  const witness = await buildFeedReference(input, registered.deployment);
  await submitConfirmed(provider, witness.built);
  async function observe(inline = false) {
    const state = await oracle.current();
    await waitUntil(provider, Number(state.datum.lastObservationUpperMs) + FIXTURE_PARAMS.minGapMs);
    await submitConfirmed(provider, await oracle.observe(10_000, state, inline ? undefined : witness.reference));
    return oracle.read();
  }
  await publish([start, start, start]);
  expect((await observe()).sources?.map(s => s.changedAfter)).toEqual([0n, 0n, 0n]);
  const active = start + 10_000_000n;
  await publish([active, active, start + 200_000_000n]);
  const warm = await observe();
  expect(warm.status).toBe("warming");
  expect(warm.price).toBe(active * PRICE_SCALE / (start - 10_000_000n));
  expect(warm.depth).toBe(2n * active);
  expect(warm.sources?.map(s => s.status)).toEqual(["included", "included", "outlier"]);
  for (let i = 0; i < 4; i++) await observe();
  expect((await oracle.read()).status).toBe("live");
  await submitConfirmed(provider, await lender.borrow(10_000_000n, 40_000_000n));
  expect((await lender.snapshot()).pool.debt).toBe(10_000_000n);
  await publish([active, start - 100_000_000n, start + 200_000_000n]);
  expect(await observe(true)).toMatchObject({ status: "suspended", twap: null, observations: 0n, depth: 0n });
  await expect(lender.borrow(10_000_000n, 40_000_000n)).rejects.toThrow(/fresh trading price/);
  const [loan] = (await lender.snapshot()).loans;
  await submitConfirmed(provider, await lender.repay(loan, loan.debt));
  expect((await lender.snapshot()).pool.debt).toBe(0n);
  await publish([start, start, start]);
  expect(await observe(true)).toMatchObject({ status: "warming", twap: null, price: PRICE_SCALE, observations: 0n });
  await publish([start, start, 50_000_000n]);
  const reduced = await observe(true);
  expect(reduced.depth).toBe(2n * start);
  expect(reduced.sources?.[2]).toMatchObject({ status: "thin", changedAfter: 0n });
}, 360_000);
