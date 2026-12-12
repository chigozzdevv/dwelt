import { deserializeAddress, type IFetcher, mConStr, mConStr0, type UTxO } from "@meshsdk/core";

import { asBytes, asInt, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { hasAsset, lovelace, outRef } from "./ledger.js";
import { ADA, type AssetId, decodeAsset, type PoolSource, poolSourceData, sameAsset } from "./pool.js";

const formats = ["minswap-v2", "sundae-v3", "wingriders-rapid"] as const;
export type Limits = {
  protocol: typeof formats[number];
  minDepth: number;
  maxIdleMs: number;
  minChangeBps: number;
};
type Pool = { source: PoolSource; poolAddress: string };
export type Rule = Pool & Limits;
export type Aggregation = { primary: Limits; additional: Rule[]; quorum: number; maxSpreadBps: number };
export type CompositeConfig = Pool & { aggregation?: Aggregation; maxStalenessMs?: number };
export type Snapshot = { tokens: bigint; lovelace: bigint; changedAfter: bigint };

export function rulesFor(config: CompositeConfig) {
  const { aggregation, maxStalenessMs: maxAge } = config;
  if (!aggregation || !Array.isArray(aggregation.additional) || !maxAge || !Number.isSafeInteger(maxAge) || maxAge < 1) {
    throw new Error("Composite feeds require source rules and an explicit expiry.");
  }
  const { quorum, maxSpreadBps, primary, additional } = aggregation;
  const pools = [{ ...primary, source: config.source, poolAddress: config.poolAddress }, ...additional];
  if (pools.length > 3 || !Number.isInteger(quorum) || quorum <= pools.length / 2 || quorum > pools.length ||
      !Number.isInteger(maxSpreadBps) || maxSpreadBps < 1 || maxSpreadBps > 1000) {
    throw new Error("Select up to three pools, a strict majority and a spread of 1 to 1000 bps.");
  }
  const seen = new Set<string>();
  for (const { protocol, source: p, poolAddress, minDepth, maxIdleMs, minChangeBps } of pools) {
    const identity = [p.authPolicy, p.authName, p.lpName].join(".");
    const shares = p.lpName !== null && /^[0-9a-f]{64}$/.test(p.lpName);
    const marker = protocol === "minswap-v2" ? p.authName === "4d5350" && shares :
      p.authPolicy === p.poolScriptHash && (protocol === "sundae-v3"
        ? /^000de140[0-9a-f]{56}$/.test(p.authName) && p.lpName === null
        : protocol === "wingriders-rapid" && p.authName === "50" && shares);
    if (!marker || seen.has(identity) || !/^[0-9a-f]{56}$/.test(p.authPolicy) ||
        !/^[0-9a-f]{56}$/.test(p.base.policyId) || !/^(?:[0-9a-f]{2}){0,32}$/.test(p.base.tokenName) ||
        !sameAsset(p.quote, ADA) || !sameAsset(p.base, config.source.base) ||
        !p.poolScriptHash || deserializeAddress(poolAddress).scriptHash !== p.poolScriptHash ||
        ![minDepth, maxIdleMs, minChangeBps].every(v => Number.isSafeInteger(v) && v > 0) ||
        maxIdleMs <= maxAge || minChangeBps > 10_000) {
      throw new Error("Invalid or duplicate composite pool, asset identity or activity limits.");
    }
    seen.add(identity);
  }
  return { pools, quorum, maxSpreadBps, maxAge };
}
export type Rules = ReturnType<typeof rulesFor>;

export function rulesData({ pools, quorum, maxSpreadBps, maxAge }: Rules) {
  return mConStr0([pools.map(p => mConStr0([mConStr(formats.indexOf(p.protocol), []), poolSourceData(p.source),
    p.minDepth, p.maxIdleMs, p.minChangeBps])), quorum, maxSpreadBps, maxAge]);
}

function matches(data: PlutusData, asset: AssetId) {
  return data?.list?.length === 2 && asBytes(data.list[0]) === asset.policyId && asBytes(data.list[1]) === asset.tokenName;
}

function quantity(utxo: UTxO, unit: string) {
  return BigInt(utxo.output.amount.find(a => a.unit === unit)?.quantity ?? "0");
}

function marked(utxo: UTxO, { source: p, poolAddress }: Rule) {
  return utxo.output.address === poolAddress && hasAsset(utxo, p.authPolicy + p.authName) &&
    (p.lpName === null || quantity(utxo, p.authPolicy + p.lpName) > 0n);
}

export function reserves(utxo: UTxO, rule: Rule, lower: number): Snapshot {
  const { source: p } = rule;
  if (!marked(utxo, rule) || !utxo.output.plutusData || deserializeAddress(utxo.output.address).scriptHash !== p.poolScriptHash) {
    throw new Error("Unauthenticated pool output.");
  }
  const data = decodeData(utxo.output.plutusData);
  const balance = quantity(utxo, p.base.policyId + p.base.tokenName);
  const coin = lovelace(utxo);
  let tokens: bigint;
  let ada: bigint;
  switch (rule.protocol) {
    case "minswap-v2": {
      const [, a, b, , x, y] = fieldsOf(data, 0, 10);
      if (!sameAsset(decodeAsset(a), ADA) || !sameAsset(decodeAsset(b), p.base)) throw new Error("Wrong Minswap pair.");
      ada = asInt(x);
      tokens = asInt(y);
      break;
    }
    case "sundae-v3": {
      const [id, pair, supply, , , , open, fees] = fieldsOf(data, 0, 8);
      if ("000de140" + asBytes(id) !== p.authName || pair.list?.length !== 2 || !matches(pair.list[0], ADA) ||
          !matches(pair.list[1], p.base) || asInt(supply) <= 0n || asInt(open) > lower || asInt(fees) < 0n) {
        throw new Error("Invalid or unopened SundaeSwap pool.");
      }
      tokens = balance;
      ada = coin - asInt(fees);
      break;
    }
    case "wingriders-rapid": {
      const [a, an, b, bn, x, y, , , , , , , , basis, lp] = fieldsOf(data, 0, 15);
      if (asBytes(a) !== "" || asBytes(an) !== "" || asBytes(b) !== p.base.policyId || asBytes(bn) !== p.base.tokenName ||
          asBytes(lp) !== p.lpName || asInt(x) < 0n || asInt(y) < 0n || asInt(basis) <= 0n) {
        throw new Error("Invalid WingRiders Rapid pool.");
      }
      tokens = balance - asInt(y);
      ada = coin - 2_000_000n - asInt(x);
      break;
    }
  }
  if (ada <= 0n || tokens <= 0n || tokens > balance || ada > coin) throw new Error("Unfunded pool reserves.");
  return { tokens, lovelace: ada, changedAfter: 0n };
}

export async function readPools(provider: Pick<IFetcher, "fetchAddressUTxOs">, rules: Rules, lower: number) {
  const samples = await Promise.all(rules.pools.map(async rule => {
    const { source: p } = rule;
    const outputs = await provider.fetchAddressUTxOs(rule.poolAddress, p.authPolicy + (p.lpName ?? p.authName));
    const pools = outputs.flatMap(utxo => {
      try {
        return [{ utxo, snapshot: reserves(utxo, rule, lower) }];
      } catch {
        return [];
      }
    });
    if (pools.length !== 1) throw new Error(`Expected one authenticated ${rule.protocol} pool, found ${pools.length}.`);
    return pools[0];
  }));
  if (new Set(samples.map(({ utxo }) => outRef(utxo))).size !== samples.length) {
    throw new Error("Each price source needs a distinct pool output.");
  }
  return samples;
}
