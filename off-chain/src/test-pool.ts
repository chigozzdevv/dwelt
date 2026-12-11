import {
  type BuiltTx, guard, mConStr0, mConStr1, mint, output, resolveScriptHash, spend, TxBuilder, type TxWallet,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { activeSigner, type MarketInput } from "./ledger.js";
import {
  ADA, assetData, FIXTURE_AUTH_NAME, FIXTURE_BASE_NAME, type FixtureDeployment, type PoolSource,
  readPool, samplePoolReserves,
} from "./pool.js";

const tokenSupply = 100_000_000_000n;
type Reserves = { ada: bigint; token: bigint };

function poolIdentity(builder: TxBuilder, deployment: FixtureDeployment) {
  const script = scriptFromBlueprint("test_pool.mint", [
    deployment.owner, mConStr0([deployment.seed.txHash, deployment.seed.outputIndex]),
  ]);
  const policy = resolveScriptHash(script.code, script.version);
  const source: PoolSource = {
    poolScriptHash: policy, authPolicy: policy, authName: FIXTURE_AUTH_NAME, lpName: null,
    base: { policyId: policy, tokenName: FIXTURE_BASE_NAME }, quote: ADA,
  };
  return { script, source, poolAddress: builder.scriptAddress(script) };
}

function poolOutput(identity: ReturnType<typeof poolIdentity>, owner: string, { ada, token }: Reserves) {
  const { source, poolAddress } = identity;
  if (token <= 0n || token > tokenSupply || ada <= 0n) throw new Error("Invalid test pool reserves.");
  return output({
    label: "pool", address: poolAddress,
    value: { lovelace: ada, [source.authPolicy + FIXTURE_AUTH_NAME]: 1n, [source.authPolicy + FIXTURE_BASE_NAME]: token },
    datum: { type: "inline", data: mConStr0([
      mConStr0([mConStr0([owner])]), assetData(ADA), assetData(source.base),
      tokenSupply, ada, token, 30, 30, mConStr1([]), mConStr0([]),
    ]) },
  });
}

export async function bootstrapTestPool(input: MarketInput & { wallet: TxWallet }, reserves: Reserves) {
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const seed = (await builder.readPayer(signer.wallet)).utxos[0];
  if (!seed) throw new Error("Fund the test pool owner before creating the pool.");
  const deployment: FixtureDeployment = { owner: signer.key, seed: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
  const identity = poolIdentity(builder, deployment);
  const built = await builder.build([
    spend.pubKey({ utxo: seed }),
    guard.pubKey({ keyHash: signer.key }),
    mint.plutus({
      script: identity.script,
      assets: { [FIXTURE_AUTH_NAME]: 1n, [FIXTURE_BASE_NAME]: tokenSupply },
      redeemer: { data: tx => mConStr0([tx.output("pool")]) },
    }),
    poolOutput(identity, signer.key, reserves),
  ], { payer: signer.wallet });
  return { built, deployment, source: identity.source, poolAddress: identity.poolAddress };
}

export async function swapTestPool(
  input: MarketInput,
  deployment: FixtureDeployment,
  from: "ada" | "token",
  amountIn: bigint,
  minOut?: bigint,
): Promise<{ built: BuiltTx; amountOut: bigint }> {
  if (amountIn <= 0n || (minOut !== undefined && minOut < 0n)) throw new Error("Invalid test pool swap amount.");
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const identity = poolIdentity(builder, deployment);
  const previous = await readPool(input.provider, identity.poolAddress, identity.source);
  const { baseReserve: token, quoteReserve: ada } = samplePoolReserves(previous, identity.source);
  const aToB = from === "ada";
  const [reserveIn, reserveOut] = aToB ? [ada, token] : [token, ada];
  const afterFee = amountIn * 9_970n;
  const amountOut = reserveOut * afterFee / (reserveIn * 10_000n + afterFee);
  if (amountOut <= 0n || (minOut !== undefined && amountOut < minOut)) {
    throw new Error("The test pool cannot meet the minimum swap output.");
  }
  const reserves = aToB ? { ada: ada + amountIn, token: token - amountOut }
    : { ada: ada - amountOut, token: token + amountIn };
  const built = await builder.build([
    spend.plutus({ utxo: previous, script: identity.script, redeemer: {
      data: tx => mConStr0([aToB ? mConStr1([]) : mConStr0([]), amountIn, minOut ?? amountOut, tx.output("pool")]),
    } }),
    poolOutput(identity, deployment.owner, reserves),
  ], { payer: signer.wallet });
  return { built, amountOut };
}
