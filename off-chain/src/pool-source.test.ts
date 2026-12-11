import { mConStr0, mConStr1, scriptAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { expect, it } from "vitest";

import { ADA, assetData } from "./pool.js";
import { NIGHT_ADA_POOL, SUNDAE_ADA_USDCX_POOL, USDCX_ASSET, readNightAdaPool, readSundaeAdaUsdcxPool } from "./pool-source.js";

const origin = 1_800_000_000;
const reserve = 1_000_000_000_000n;
const pool = NIGHT_ADA_POOL;

function poolOutput(index: number, time: number, ada: bigint, base = pool.base) {
  const datum = serializeData(mConStr0([
    mConStr0([]), assetData(ADA), assetData(base), 1, ada, reserve, 30, 30, mConStr0([]), mConStr0([]),
  ]), "Mesh");
  return {
    address: pool.address, tx_hash: index.toString(16).padStart(64, "0"), tx_index: 1,
    block_time: origin + time, is_spent: false, value: ada.toString(), inline_datum: { bytes: datum },
    asset_list: [
      { policy_id: pool.authPolicy, asset_name: pool.authName, quantity: "1" },
      { policy_id: pool.authPolicy, asset_name: pool.lpName, quantity: "100" },
      { policy_id: base.policyId, asset_name: base.tokenName, quantity: reserve.toString() },
    ],
  };
}

function chain(quoteAt1100 = reserve * 2n) {
  const rows = [
    poolOutput(1, 500, reserve * 2n), poolOutput(2, 800, reserve * 3n), poolOutput(3, 1100, quoteAt1100),
    poolOutput(4, 1500, reserve * 4n), poolOutput(5, 1560, reserve * 4n),
  ];
  return async (url: URL, options: RequestInit) => {
    expect(url.hostname).toBe("api.koios.rest");
    if (url.pathname.endsWith("/asset_utxos")) {
      return Response.json([poolOutput(6, 1590, reserve * 4n, USDCX_ASSET), rows[4]]);
    }
    const { _tx_hashes } = JSON.parse(options.body as string);
    const index = rows.findIndex(row => row.tx_hash === _tx_hashes[0]);
    const row = rows[index];
    return Response.json([{
      tx_hash: row.tx_hash, tx_timestamp: row.block_time, absolute_slot: row.block_time, tx_block_index: 0,
      outputs: [row], inputs: rows.slice(Math.max(0, index - 1), index),
    }]);
  };
}

it("weights historical states and ends the window at the last actual reserve change", async () => {
  const reader = chain();
  const result = await readNightAdaPool({ now: () => (origin + 1600) * 1000, fetch: reader as typeof fetch });
  expect(result).toMatchObject({
    price: 2_333_333_333_333n,
    observedAtMs: BigInt(origin + 1500) * 1000n,
    windowStartMs: BigInt(origin + 600) * 1000n,
    windowEndMs: BigInt(origin + 1500) * 1000n,
  });
  expect(result.observations).toHaveLength(5);
});

it("fails closed when a fresh pool output does not contain a fresh change", async () => {
  await expect(readNightAdaPool({ now: () => (origin + 2100) * 1000, fetch: chain() as typeof fetch }))
    .rejects.toThrow("reserve change is outside its freshness limit");
});

it("rejects a time-weighted window with an underfunded historical quote reserve", async () => {
  await expect(readNightAdaPool({
    now: () => (origin + 1600) * 1000,
    fetch: chain(49_999_000_000n) as typeof fetch,
  })).rejects.toThrow("fell below its minimum quote reserve");
});

const sundae = SUNDAE_ADA_USDCX_POOL;
const poolNft = "000de140" + sundae.identifier;
function sundaeOutput(index: number, time: number, ada: bigint, fees: bigint, nft = poolNft) {
  const assets = [["", ""], [USDCX_ASSET.policyId, USDCX_ASSET.tokenName]];
  const datum = serializeData(mConStr0([
    sundae.identifier, assets, 100, 30, 30, mConStr1([]), 0, fees,
  ]), "Mesh");
  return {
    address: sundae.address, tx_hash: index.toString(16).padStart(64, "0"), tx_index: 0,
    block_time: origin + time, is_spent: false, value: (ada + fees).toString(), inline_datum: { bytes: datum },
    asset_list: [
      { policy_id: sundae.policyId, asset_name: nft, quantity: "1" },
      { policy_id: USDCX_ASSET.policyId, asset_name: USDCX_ASSET.tokenName, quantity: reserve.toString() },
    ],
  };
}

function sundaeChain(nft = poolNft, address = sundae.address) {
  const rows = [
    sundaeOutput(1, 500, reserve * 2n, 0n),
    sundaeOutput(2, 800, reserve * 4n, 1_000_000_000n),
    sundaeOutput(3, 1100, reserve * 2n, 2_000_000_000n),
    sundaeOutput(4, 1500, reserve * 4n, 3_000_000_000n),
    sundaeOutput(5, 1560, reserve * 4n, 4_000_000_000n, nft),
  ];
  rows[4].address = address;
  return (async (url: URL, options: RequestInit) => {
    const { _asset_list, _tx_hashes } = JSON.parse(options.body as string);
    if (url.pathname.endsWith("/asset_utxos")) {
      expect(_asset_list).toEqual([[sundae.policyId, poolNft]]);
      return Response.json([rows[4]]);
    }
    const index = rows.findIndex(row => row.tx_hash === _tx_hashes[0]);
    const row = rows[index];
    return Response.json([{
      tx_hash: row.tx_hash, tx_timestamp: row.block_time, absolute_slot: row.block_time, tx_block_index: 0,
      outputs: [row], inputs: rows.slice(Math.max(0, index - 1), index),
    }]);
  }) as typeof fetch;
}

it("weights Sundae V3's tradable reserves and ignores fee-only changes", async () => {
  const reading = await readSundaeAdaUsdcxPool({ now: () => (origin + 1600) * 1000, fetch: sundaeChain() });
  expect(reading).toMatchObject({
    price: 416_666_666_666n,
    observedAtMs: BigInt(origin + 1500) * 1000n,
    windowStartMs: BigInt(origin + 600) * 1000n,
    windowEndMs: BigInt(origin + 1500) * 1000n,
  });
  expect(reading.observations.at(-1)).toMatchObject({ baseReserve: reserve * 4n, quoteReserve: reserve });
});

it("requires the Sundae V3 pool NFT even when the ledger output holds the matching LP token", async () => {
  const lpToken = "0014df10" + sundae.identifier;
  await expect(readSundaeAdaUsdcxPool({ now: () => (origin + 1600) * 1000, fetch: sundaeChain(lpToken) }))
    .rejects.toThrow("exactly one authenticated unspent ADA/USDCx pool output");
});

it("follows the Sundae V3 pool NFT through staking credential changes under the same payment script", async () => {
  const rotated = serializeAddressObj(scriptAddress(sundae.policyId), 1);
  await expect(readSundaeAdaUsdcxPool({
    now: () => (origin + 1600) * 1000, fetch: sundaeChain(poolNft, rotated),
  })).resolves.toMatchObject({ price: 416_666_666_666n });

  const otherScript = serializeAddressObj(scriptAddress("c".repeat(56)), 1);
  await expect(readSundaeAdaUsdcxPool({
    now: () => (origin + 1600) * 1000, fetch: sundaeChain(poolNft, otherScript),
  })).rejects.toThrow("exactly one authenticated unspent ADA/USDCx pool output");
});
