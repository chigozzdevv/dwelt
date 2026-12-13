import type { PoolSource } from "./pool.js";

export const nativeSymbols = {
  "": "tMIN", "tusdm-ada": "tUSDM",
  "tmin-ada-v2": "tMIN", "tusdm-ada-v2": "tUSDM", "usdcx-ada-v2": "USDCx",
} as const;
export type NativePair = keyof typeof nativeSymbols;

export function isNativePair(id: string): id is NativePair {
  return Object.hasOwn(nativeSymbols, id);
}

export const POOL_WINDOW_MS = 30 * 60_000;
export const PREPROD_MINSWAP_V2 = {
  poolScriptHash: "d6ba9b7509eac866288ff5072d2a18205ac56f744bc82dcd808cb8fe",
  authPolicy: "d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b",
  authName: "4d5350",
};

export const pairId = ({ baseSymbol }: MainnetFeed) => baseSymbol.toLowerCase() + "-ada";

export type MainnetFeed = {
  baseSymbol: string;
  baseDecimals: number;
  poolAddress: string;
  source: PoolSource & { lpName: string };
};

function pool(baseSymbol: string, baseDecimals: number, policyId: string, tokenName: string, lpName: string): MainnetFeed {
  return {
    baseSymbol, baseDecimals,
    poolAddress: "addr1z84q0denmyep98ph3tmzwsmw0j7zau9ljmsqx6a4rvaau66j2c79gy9l76sdg0xwhd7r0c0kna0tycz4y5s6mlenh8pq777e2a",
    source: {
      poolScriptHash: "ea07b733d932129c378af627436e7cbc2ef0bf96e0036bb51b3bde6b",
      authPolicy: "f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c",
      authName: "4d5350", lpName,
      base: { policyId, tokenName }, quote: { policyId: "", tokenName: "" },
    },
  };
}

export const POOLS = {
  NIGHT: pool("NIGHT", 6,
    "0691b2fecca1ac4f53cb6dfb00b7013e561d1f34403b957cbb5af1fa", "4e49474854",
    "e74c52975908a612d5ce68327040d449aae99f8b463bb6de046a1b23c5713169"),
  USDM: pool("USDM", 6,
    "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad", "0014df105553444d",
    "7dd6988c5a86693c76aeec1ea94afa41770be0de21a775ca7a2a1eabdb6a0171"),
  USDA: pool("USDA", 6,
    "fe7c786ab321f41c654ef6c1af7b3250a613c24e4213e0425a7ae456", "55534441",
    "ee5cfbc5b0dc10c873a0bcc69e49b9af21b899f59337a894874c6b596c2da136"),
  IAG: pool("IAG", 6,
    "5d16cc1a177b5d9ba9cfa9793b07e60f1fb70fea1f8aef064415d114", "494147",
    "7b12f25ce8d6f424e1edbc8b61f0742fb13252605f31dc40373d6a245e8ec1d1"),
  SNEK: pool("SNEK", 0,
    "279c909f348e533da5808898f87f9a14bb2c3dfbbacccd631d927a3f", "534e454b",
    "2ffadbb87144e875749122e0bbb9f535eeaa7f5660c6c4a91bcc4121e477f08d"),
  MIN: pool("MIN", 6,
    "29d222ce763455e3d7a09a665ce554f00ac89d2e99a1a83d267170c6", "4d494e",
    "82e2b1fd27a7712a1a9cf750dfbea1a5778611b20e06dd6a611df7a643f8cb75"),
  DJED: pool("DJED", 6,
    "8db269c3ec630e06ae29f74bc39edd1f87c819f1056206e879a1cd61", "446a65644d6963726f555344",
    "a939812d08cfb6066e17d2914a7272c6b8c0197acdf68157d02c73649cc3efc0"),
  STRIKE: pool("STRIKE", 6,
    "f13ac4d66b3ee19a6aa0f2a22298737bd907cc95121662fc971b5275", "535452494b45",
    "73e1518e92f367fd5820ac2da1d40ab24fbca1d6cb2c28121ad92f57aff8abce"),
  iUSD: pool("iUSD", 6,
    "f66d78b4a3cb3d37afa0ec36461e51ecbde00f26c8f0a68f94b69880", "69555344",
    "452089abb5bf8cc59b678a2cd7b9ee952346c6c0aa1cf27df324310a70d02fc3"),
  LQ: pool("LQ", 6,
    "da8c30857834c6ae7203935b89278c532b3995245295456f993e1d24", "4c51",
    "6263e0101384dace4d7a8dadf0e6d45c8d43c8872604118ee82e3f2212934917"),
  USDCx: pool("USDCx", 6,
    "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34", "5553444378",
    "4c414a51eac26e5f913a91265c2882e013e1d74dab9a5fe2f875f7df7c9bb4c1"),
  WMTX: pool("WMTX", 6,
    "e5a42a1a1d3d1da71b0449663c32798725888d2eb0843c4dabeca05a", "576f726c644d6f62696c65546f6b656e58",
    "686db0c143a3a2cc19099d8909e315c4ed761a6ac5a3c5998c651d5e9d3cb253"),
} as const;

export const MAINNET_FEEDS: readonly MainnetFeed[] = Object.values(POOLS);
