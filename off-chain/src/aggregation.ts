import { type IFetcher, mConStr0, type UTxO } from "@meshsdk/core";
import { asInt, decodeData, fieldsOf } from "./data.js";
import { hasAsset, lovelace, type Validity } from "./ledger.js";
import { PRICE_SCALE } from "./price-scale.js";
import type { Rules, Snapshot } from "./reserves.js";

export const activityData = (states: Snapshot[], minDepth: number) =>
  mConStr0([minDepth, states.map(s => mConStr0([s.tokens, s.lovelace, s.changedAfter]))]);

export async function readActivity(provider: IFetcher, feed: UTxO, unit: string, count: number, observed: bigint) {
  const address = feed.output.address;
  const activity = unit + "01";
  const outputs = (await provider.fetchAddressUTxOs(address, activity)).filter(u =>
    u.output.address === address && u.input.txHash === feed.input.txHash && hasAsset(u, activity) &&
    u.output.amount.length === 2 && lovelace(u) > 0n && !u.output.scriptRef);
  const [utxo] = outputs;
  if (outputs.length !== 1 || !utxo.output.plutusData) throw new Error("Missing matching Dwelt activity output.");
  const [floor, samples] = fieldsOf(decodeData(utxo.output.plutusData), 0, 2);
  const minDepth = Number(asInt(floor));
  if (!Number.isSafeInteger(minDepth) || minDepth < 1) throw new Error("Invalid activity depth.");
  const states = samples.list?.map(item => {
    const [x, y, changed] = fieldsOf(item, 0, 3).map(asInt);
    if (x <= 0n || y <= 0n || changed < 0n || changed >= observed) throw new Error("Invalid reserve snapshot.");
    return { tokens: x, lovelace: y, changedAfter: changed };
  });
  if (states?.length !== count) throw new Error("Invalid activity count.");
  return { utxo, states, minDepth };
}

const abs = (n: bigint) => n < 0n ? -n : n;
export function track(rules: Rules, previous: Snapshot[], fresh: Snapshot[], observed: bigint, minDepth: number) {
  if (previous.length !== rules.pools.length || fresh.length !== rules.pools.length) throw new Error("Missing pool snapshots.");
  return rules.pools.map((rule, i) => {
    const old = previous[i];
    const current = fresh[i];
    const x = current.tokens - old.tokens;
    const y = current.lovelace - old.lovelace;
    const threshold = BigInt(rule.minChangeBps);
    const minimum = BigInt(Math.max(minDepth, rule.minDepth));
    const moved = x * y < 0n && abs(x) * 10_000n >= old.tokens * threshold && abs(y) * 10_000n >= old.lovelace * threshold;
    const changedAfter = old.lovelace < minimum || current.lovelace < minimum ? 0n : moved ? observed : old.changedAfter;
    return { ...current, changedAfter };
  });
}

type Status = "thin" | "inactive" | "unpriced" | "eligible" | "disagreement" | "outlier" | "included";
export type SourceReading = Snapshot & { protocol: Rules["pools"][number]["protocol"]; price: bigint; status: Status };

function quorumGroup(ordered: SourceReading[], rules: Rules) {
  if (ordered.length < rules.quorum) return [];
  const [a, b, c] = ordered;
  const close = (x: SourceReading, y: SourceReading) =>
    (y.price - x.price) * 10_000n <= x.price * BigInt(rules.maxSpreadBps);
  if (close(a, ordered.at(-1)!)) return ordered;
  if (!c || rules.quorum === 3 || close(a, b) === close(b, c)) return [];
  return close(a, b) ? [a, b] : [b, c];
}

export function consensus(rules: Rules, states: Snapshot[], minDepth: number, range: Pick<Validity, "from" | "until">) {
  if (states.length !== rules.pools.length) throw new Error("Missing pool snapshots.");
  const end = BigInt(range.from) + BigInt(rules.maxAge);
  const expiry = end < range.until ? BigInt(range.until) : end;
  const sources: SourceReading[] = rules.pools.map((rule, i) => {
    const s = states[i];
    const price = s.lovelace * PRICE_SCALE / s.tokens;
    const status = s.lovelace < Math.max(rule.minDepth, minDepth) ? "thin" : !price ? "unpriced" :
      !s.changedAfter || s.changedAfter + BigInt(rule.maxIdleMs) < expiry ? "inactive" : "eligible";
    return { ...s, protocol: rule.protocol, price, status };
  });
  const candidates = sources.filter(s => s.status === "eligible")
    .sort((a, b) => a.price < b.price ? -1 : a.price > b.price ? 1 : 0);
  const group = quorumGroup(candidates, rules);
  if (!group.length) {
    if (candidates.length >= rules.quorum) for (const source of candidates) source.status = "disagreement";
    return { sources, quote: null };
  }
  for (const source of candidates) source.status = group.includes(source) ? "included" : "outlier";
  const price = group.length === 2 ? (group[0].price + group[1].price) / 2n : group[Math.floor(group.length / 2)].price;
  const depth = group.reduce((sum, s) => sum + s.lovelace, 0n);
  return { sources, quote: { price, depth } };
}
