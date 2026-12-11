import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  guard,
  type IFetcher,
  mConStr0,
  mConStr1,
  mint,
  output,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, decodeData, fieldsOf, type PlutusData } from "./data.js";
import { PRICE_SCALE } from "./price-scale.js";
import { activeSigner, hasAsset, type MarketInput } from "./ledger.js";

export { PRICE_SCALE };
export const FIXTURE_AUTH_NAME = "4d5350";
export const FIXTURE_BASE_NAME = "7444574c54";
const FIXTURE_SUPPLY = 100_000_000_000n;

export type AssetId = { policyId: string; tokenName: string };
export type PoolSource = {
  poolScriptHash: string;
  authPolicy: string;
  authName: string;
  lpName: string | null;
  base: AssetId;
  quote: AssetId;
};

export type FixtureDeployment = {
  owner: string;
  seed: { txHash: string; outputIndex: number };
};

export const ADA: AssetId = { policyId: "", tokenName: "" };

export const sameAsset = (a: AssetId, b: AssetId): boolean =>
  a.policyId === b.policyId && a.tokenName === b.tokenName;

export const invertPoolSource = (source: PoolSource): PoolSource => ({ ...source, base: source.quote, quote: source.base });

export const assetData = ({ policyId, tokenName }: AssetId): Data => mConStr0([policyId, tokenName]);

export function decodeAsset(data: PlutusData | undefined): AssetId {
  const [policyId, tokenName] = fieldsOf(data, 0, 2);
  return { policyId: asBytes(policyId), tokenName: asBytes(tokenName) };
}

export const poolSourceData = (source: PoolSource): Data => mConStr0([
  source.poolScriptHash, source.authPolicy, source.authName,
  source.lpName === null ? mConStr1([]) : mConStr0([source.lpName]),
  assetData(source.base), assetData(source.quote),
]);

function assetUnit(asset: AssetId): string {
  return asset.policyId + asset.tokenName || "lovelace";
}

export function poolSample(utxo: UTxO, source: PoolSource): { price: bigint; depth: bigint } {
  const { price, quoteReserve } = samplePoolReserves(utxo, source);
  return { price, depth: quoteReserve };
}

export function samplePoolReserves(utxo: UTxO, source: PoolSource): {
  price: bigint;
  baseReserve: bigint;
  quoteReserve: bigint;
} {
  const { scriptHash } = deserializeAddress(utxo.output.address);
  const quantity = (unit: string) => BigInt(utxo.output.amount.find((asset) => asset.unit === unit)?.quantity ?? "0");
  if (scriptHash !== source.poolScriptHash || !utxo.output.plutusData ||
    !hasAsset(utxo, source.authPolicy + source.authName) ||
    (source.lpName === null ? source.authPolicy !== source.poolScriptHash
      : source.lpName === source.authName || quantity(source.authPolicy + source.lpName) <= 0n)) {
    throw new Error("This output does not hold the authenticated source pool.");
  }
  const [, assetA, assetB, , reserveA, reserveB] = fieldsOf(decodeData(utxo.output.plutusData), 0, 10);
  const a = assetUnit(decodeAsset(assetA));
  const b = assetUnit(decodeAsset(assetB));
  const base = assetUnit(source.base);
  const quote = assetUnit(source.quote);
  if (base === quote || !((a === base && b === quote) || (a === quote && b === base))) {
    throw new Error("The source pool's assets differ from the feed's pair.");
  }
  const baseReserve = asInt(a === base ? reserveA : reserveB);
  const quoteReserve = asInt(a === quote ? reserveA : reserveB);
  if (baseReserve <= 0n || quoteReserve <= 0n || quantity(base) < baseReserve || quantity(quote) < quoteReserve) {
    throw new Error("The source pool's reserves are empty or underfunded.");
  }
  const price = (quoteReserve * PRICE_SCALE) / baseReserve;
  if (price <= 0n) throw new Error("The source pool price rounds to zero.");
  return { price, baseReserve, quoteReserve };
}

export async function readPool(provider: IFetcher, address: string, source: PoolSource): Promise<UTxO> {
  const unit = source.authPolicy + source.authName;
  const utxos = await provider.fetchAddressUTxOs(address, unit);
  const matching = utxos.filter((utxo) => {
    try {
      poolSample(utxo, source);
      return true;
    } catch {
      return false;
    }
  });
  if (matching.length !== 1) throw new Error(`Expected one matching source pool at ${address}, found ${matching.length}.`);
  return matching[0];
}

function fixtureScript(deployment: FixtureDeployment) {
  return scriptFromBlueprint("fixture_pool.mint", [
    deployment.owner, mConStr0([deployment.seed.txHash, deployment.seed.outputIndex]),
  ]);
}

function fixtureSource(hash: string): PoolSource {
  return {
    poolScriptHash: hash, authPolicy: hash, authName: FIXTURE_AUTH_NAME, lpName: null,
    base: { policyId: hash, tokenName: FIXTURE_BASE_NAME }, quote: ADA,
  };
}

const fixtureDatum = (source: PoolSource, owner: string, base: bigint, quote: bigint): Data => mConStr0([
  mConStr0([mConStr0([owner])]), assetData(source.quote), assetData(source.base),
  FIXTURE_SUPPLY, quote, base, 30, 30, mConStr1([]), mConStr0([]),
]);

const fixtureValue = (source: PoolSource, base: bigint, quote: bigint) => {
  if (base <= 0n || base > FIXTURE_SUPPLY || quote <= 0n) {
    throw new Error("Fixture reserves must be positive and within its minted supply.");
  }
  return {
    lovelace: quote,
    [assetUnit(source.base)]: base,
    [source.authPolicy + source.authName]: 1n,
  };
};

export async function bootstrapFixture(
  input: MarketInput & { wallet: TxWallet },
  baseReserve: bigint,
  quoteReserve: bigint,
): Promise<{ built: BuiltTx; fixture: FixtureDeployment; source: PoolSource; poolAddress: string }> {
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const seed = (await builder.readPayer(signer.wallet)).utxos[0];
  if (!seed) throw new Error("Fund the fixture owner before deploying the pool.");
  const fixture = { owner: signer.key, seed: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
  const script = fixtureScript(fixture);
  const hash = resolveScriptHash(script.code, script.version);
  const source = fixtureSource(hash);
  const poolAddress = builder.scriptAddress(script);
  const built = await builder.build([
    spend.pubKey({ utxo: seed }),
    guard.pubKey({ keyHash: signer.key }),
    mint.plutus({
      script,
      assets: { [FIXTURE_AUTH_NAME]: 1n, [FIXTURE_BASE_NAME]: FIXTURE_SUPPLY },
      redeemer: { data: (tx) => mConStr0([tx.output("pool")]) },
    }),
    output({ label: "pool", address: poolAddress, value: fixtureValue(source, baseReserve, quoteReserve),
      datum: { type: "inline", data: fixtureDatum(source, signer.key, baseReserve, quoteReserve) } }),
  ], { payer: signer.wallet });
  return { built, fixture, source, poolAddress };
}

export async function setFixtureReserves(
  input: MarketInput,
  fixture: FixtureDeployment,
  source: PoolSource,
  poolAddress: string,
  baseReserve: bigint,
  quoteReserve: bigint,
): Promise<BuiltTx> {
  const script = fixtureScript(fixture);
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  if (signer.key !== fixture.owner) throw new Error("Only the fixture owner can change pool reserves.");
  const canonical = fixtureSource(resolveScriptHash(script.code, script.version));
  const inverted = sameAsset(source.base, ADA);
  const expected = inverted ? invertPoolSource(canonical) : canonical;
  if (source.poolScriptHash !== expected.poolScriptHash || source.authPolicy !== expected.authPolicy ||
    source.authName !== expected.authName || source.lpName !== expected.lpName ||
    !sameAsset(source.base, expected.base) || !sameAsset(source.quote, expected.quote) ||
    poolAddress !== builder.scriptAddress(script)) {
    throw new Error("The configured pool is not the selected local fixture.");
  }
  const [nativeReserve, adaReserve] = inverted ? [quoteReserve, baseReserve] : [baseReserve, quoteReserve];
  const pool = await readPool(input.provider, poolAddress, source);
  return builder.build([
    guard.pubKey({ keyHash: signer.key }),
    spend.plutus({ utxo: pool, script, redeemer: { data: (tx) => mConStr0([tx.output("pool")]) } }),
    output({ label: "pool", address: poolAddress, value: fixtureValue(canonical, nativeReserve, adaReserve),
      datum: { type: "inline", data: fixtureDatum(canonical, signer.key, nativeReserve, adaReserve) } }),
  ], { payer: signer.wallet });
}
