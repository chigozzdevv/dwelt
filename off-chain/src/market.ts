import {
  type BuiltTx,
  type Data,
  guard,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr,
  minCoin,
  networkConfig,
  output,
  pubKeyAddress,
  referenceInput,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxPart,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, constructorOf, decodeData, fieldsOf } from "./data.js";
import { DirectOracle, type DirectPriceReading } from "./direct-oracle.js";
import { fxScriptHash } from "./fx.js";
import { activeSigner, lovelace, type MarketInput, outRef, type Signer, type Validity } from "./ledger.js";
import { DweltOracle, isDirectMarket, type DirectMarketDeployment, type MarketDeployment, type PoolMarketDeployment, type PoolPriceReading, type PriceReading } from "./oracle.js";
import { ADA, PRICE_SCALE, sameAsset } from "./pool.js";
import { isLiquidatable, type MarketPricing, usdPnlNumerator, validateUsdRisk } from "./pricing.js";

export type Side = "long" | "short";
export type Offer = { utxo: UTxO; owner: string; reserve: bigint };
export type Position = {
  utxo: UTxO;
  trader: string;
  lp: string;
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  reserve: bigint;
};
export type OpenPosition = { side: Side; size: bigint; margin: bigint };
export type Settlement = { pnl: bigint; trader: bigint; lp: bigint };

type MarketState = { kind: "offer"; state: Offer } | { kind: "position"; state: Position };
const sideData = (side: Side): Data => side === "long" ? mConStr0([]) : mConStr1([]);

function positionData(position: Omit<Position, "utxo">): Data {
  return mConStr1([
    position.trader, position.lp, sideData(position.side), position.size,
    position.entryPrice, position.margin, position.reserve,
  ]);
}

function decodeMarketState(utxo: UTxO): MarketState | undefined {
  if (!utxo.output.plutusData || utxo.output.amount.length !== 1 || lovelace(utxo) <= 0n) return undefined;
  try {
    const datum = decodeData(utxo.output.plutusData);
    if (constructorOf(datum) === 0) {
      const [owner] = fieldsOf(datum, 0, 1);
      const key = asBytes(owner);
      if (!/^[\da-f]{56}$/.test(key)) return undefined;
      return { kind: "offer", state: { utxo, owner: key, reserve: lovelace(utxo) } };
    }
    const [trader, lp, side, size, entry, margin, reserve] = fieldsOf(datum, 1, 7);
    const variant = constructorOf(side);
    if ((variant !== 0 && variant !== 1) || side.fields?.length !== 0) return undefined;
    const decoded: Position = {
      utxo, trader: asBytes(trader), lp: asBytes(lp), side: variant === 0 ? "long" : "short",
      size: asInt(size), entryPrice: asInt(entry), margin: asInt(margin), reserve: asInt(reserve),
    };
    if (![decoded.trader, decoded.lp].every((key) => /^[\da-f]{56}$/.test(key)) ||
      decoded.size <= 0n || decoded.entryPrice <= 0n || decoded.margin <= 0n || decoded.reserve <= 0n ||
      decoded.margin + decoded.reserve !== lovelace(utxo)) return undefined;
    return { kind: "position", state: decoded };
  } catch {
    return undefined;
  }
}

export function settlePosition(
  position: Pick<Position, "side" | "size" | "entryPrice" | "margin" | "reserve">,
  exitPrice: bigint,
  mode: "ada" | "usd" = "ada",
): Settlement {
  const { margin, reserve } = position;
  if (mode === "usd" && exitPrice <= 0n) throw new Error("A USD position needs a positive exit price.");
  const raw = usdPnlNumerator(position, exitPrice) / (mode === "usd" ? exitPrice : PRICE_SCALE);
  const pnl = raw > reserve ? reserve : raw < -margin ? -margin : raw;
  return { pnl, trader: margin + pnl, lp: reserve - pnl };
}

function pricingParts(reading: MarketPricing & { range: Validity }): TxPart[] {
  return [referenceInput({ utxo: reading.utxo }), validity(reading.range),
    ...(reading.fxUtxo ? [referenceInput({ utxo: reading.fxUtxo })] : [])];
}

type MarketOracle<D extends MarketDeployment> = D extends DirectMarketDeployment ? DirectOracle : DweltOracle;

function marketOracle<D extends MarketDeployment>(deployment: D, input: MarketInput): MarketOracle<D>;
function marketOracle(deployment: MarketDeployment, input: MarketInput) {
  return isDirectMarket(deployment) ? new DirectOracle({ ...input, deployment }) : new DweltOracle({ ...input, deployment });
}

export class DweltMarket<D extends MarketDeployment = MarketDeployment> {
  readonly oracle: MarketOracle<D>;
  readonly address: string;
  readonly deployment: D;
  private readonly builder: TxBuilder;
  private readonly script;
  private readonly networkId: 0 | 1;

  constructor(private readonly input: MarketInput & { deployment: D }) {
    const { network, deployment } = input;
    this.deployment = deployment;
    this.networkId = networkConfig(network).networkId;
    this.builder = new TxBuilder(input);
    this.oracle = marketOracle(deployment, input);
    if (isDirectMarket(deployment)) {
      const { feed, usd } = deployment;
      this.script = scriptFromBlueprint("spot_perp.spend", [mConStr0([
        fxScriptHash(feed, network), feed.policyId, feed.tokenName, feed.maxAgeMs,
        usd.maxLeverage, usd.maintenanceBps, usd.outageMs,
      ])]);
    } else {
      if (![deployment.windowMs, deployment.maxStalenessMs, deployment.warmup].every((v) =>
        Number.isSafeInteger(v) && v > 0) || deployment.warmup > 36) {
        throw new Error("Invalid market price window, maximum staleness, or warm-up.");
      }
      const { usd, source } = deployment;
      if (usd) {
        if (!sameAsset(source.base, ADA) || !/^[0-9a-f]{56}$/.test(source.quote.policyId) ||
          !usd.fx?.stableAsset || !sameAsset(source.quote, usd.fx.stableAsset) || deployment.baseDecimals !== 6) {
          throw new Error("The USD market needs an ADA base, a six-decimal stable quote, and its matching stable/USD oracle.");
        }
        validateUsdRisk(usd, Math.max(deployment.maxStalenessMs, usd.fx.maxAgeMs));
        this.script = scriptFromBlueprint("dollar.spend", [mConStr0([
          this.oracle.policyId, deployment.feedName, source.quote.policyId, source.quote.tokenName,
          fxScriptHash(usd.fx, network), usd.fx.policyId, usd.fx.tokenName, deployment.windowMs,
          deployment.maxStalenessMs, deployment.warmup, usd.fx.maxAgeMs, usd.maxLeverage,
          usd.maintenanceBps, usd.outageMs,
        ])]);
      } else {
        this.script = scriptFromBlueprint("perp.spend", [
          this.oracle.policyId, deployment.feedName, deployment.windowMs, deployment.maxStalenessMs, deployment.warmup,
        ]);
      }
    }
    this.address = this.builder.scriptAddress(this.script);
  }

  readPrice(this: DweltMarket<DirectMarketDeployment>): Promise<DirectPriceReading>;
  readPrice(this: DweltMarket<PoolMarketDeployment>): Promise<PoolPriceReading>;
  readPrice(): Promise<PriceReading>;
  readPrice(): Promise<PriceReading> {
    return this.oracle.read();
  }

  async observe(): Promise<BuiltTx> {
    if (this.oracle instanceof DirectOracle) throw new Error("ADA/USD reports are published by the designated publisher.");
    return this.oracle.observe();
  }

  private async marketStates(): Promise<MarketState[]> {
    const states = await this.input.provider.fetchAddressUTxOs(this.address);
    return states.flatMap((utxo) => {
      const record = utxo.output.address === this.address ? decodeMarketState(utxo) : undefined;
      return record ? [record] : [];
    });
  }

  async listOffers(): Promise<Offer[]> {
    return (await this.marketStates()).flatMap((record) => record.kind === "offer" ? [record.state] : []);
  }

  async listPositions(): Promise<Position[]> {
    return (await this.marketStates()).flatMap((record) => record.kind === "position" ? [record.state] : []);
  }

  private current(kind: "offer", ref: UTxO): Promise<Offer>;
  private current(kind: "position", ref: UTxO): Promise<Position>;
  private async current(kind: "offer" | "position", ref: UTxO): Promise<Offer | Position> {
    const match = (await this.marketStates()).find((record) => record.kind === kind && outRef(record.state.utxo) === outRef(ref));
    if (!match) throw new Error(`This ${kind} output is no longer available. Refresh market state.`);
    return match.state;
  }

  async createOffer(reserve: bigint): Promise<BuiltTx> {
    if (reserve <= 0n) throw new Error("Offer reserve must be positive.");
    const signer = await activeSigner(this.builder, this.input.wallet);
    return this.builder.build(output({ label: "offer", address: this.address, value: { lovelace: reserve },
      datum: { type: "inline", data: mConStr0([signer.key]) } }), { payer: signer.wallet });
  }

  private async payoutParts(payouts: Map<string, bigint>, signer: Signer) {
    const params = await this.input.provider.fetchProtocolParameters(Number.NaN);
    return [...payouts].flatMap(([key, amount]) => {
      if (amount <= 0n) return [];
      const address = key === signer.key ? signer.address : serializeAddressObj(pubKeyAddress(key), this.networkId);
      const part = output({ address, value: { lovelace: amount } });
      const minimum = minCoin(part, params);
      return [minimum > amount ? output({ address, value: { lovelace: minimum } }) : part];
    });
  }

  async withdrawOffer(offer: Offer): Promise<BuiltTx> {
    const signer = await activeSigner(this.builder, this.input.wallet);
    const live = await this.current("offer", offer.utxo);
    if (live.owner !== signer.key) throw new Error("Only this offer's LP can withdraw it.");
    return this.builder.build([
      guard.pubKey({ keyHash: signer.key }),
      spend.plutus({ utxo: live.utxo, script: this.script, redeemer: { data: mConStr0([]) } }),
      ...await this.payoutParts(new Map([[live.owner, live.reserve]]), signer),
    ], { payer: signer.wallet });
  }

  async openPosition(offer: Offer, input: OpenPosition): Promise<BuiltTx> {
    if ((input.side !== "long" && input.side !== "short") || input.size <= 0n || input.margin <= 0n) {
      throw new Error("A position needs a side, positive size, and positive margin.");
    }
    const signer = await activeSigner(this.builder, this.input.wallet);
    const [live, reading] = await Promise.all([this.current("offer", offer.utxo), this.oracle.tradingPrice()]);
    const usd = this.deployment.usd;
    if (usd) {
      if (input.size > live.reserve || input.size > input.margin * BigInt(usd.maxLeverage) ||
        input.margin * 10_000n <= input.size * BigInt(usd.maintenanceBps)) {
        throw new Error("Size exceeds funded reserve or allowed leverage, or margin is at or below maintenance.");
      }
    } else {
      const notional = input.size * reading.price;
      if (notional < PRICE_SCALE || notional > live.reserve * PRICE_SCALE) {
        throw new Error("Position notional must be at least one lovelace and no greater than the offer reserve.");
      }
    }
    const position = { trader: signer.key, lp: live.owner, entryPrice: reading.price, reserve: live.reserve, ...input };
    return this.builder.build([
      guard.pubKey({ keyHash: signer.key }), ...pricingParts(reading),
      spend.plutus({ utxo: live.utxo, script: this.script,
        redeemer: { data: mConStr1([signer.key, sideData(input.side), input.size, input.margin]) } }),
      output({ label: "position", address: this.address, value: { lovelace: position.margin + position.reserve },
        datum: { type: "inline", data: positionData(position) } }),
    ], { payer: signer.wallet });
  }

  async addMargin(position: Position, amount: bigint): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("Added margin must be positive.");
    const signer = await activeSigner(this.builder, this.input.wallet);
    const live = await this.current("position", position.utxo);
    if (live.trader !== signer.key) throw new Error("Only the trader can add margin to this position.");
    const updated = { ...live, margin: live.margin + amount };
    return this.builder.build([
      guard.pubKey({ keyHash: signer.key }),
      spend.plutus({ utxo: live.utxo, script: this.script, redeemer: { data: mConStr2([amount]) } }),
      output({ label: "position", address: this.address, value: { lovelace: updated.margin + updated.reserve },
        datum: { type: "inline", data: positionData(updated) } }),
    ], { payer: signer.wallet });
  }

  closePosition(position: Position): Promise<BuiltTx> {
    return this.pricedExit(position, false);
  }

  liquidatePosition(position: Position): Promise<BuiltTx> {
    return this.pricedExit(position, true);
  }

  private async pricedExit(position: Position, liquidation: boolean): Promise<BuiltTx> {
    const usd = this.deployment.usd;
    if (liquidation && !usd) throw new Error("Liquidation applies to USD markets.");
    const signer = await activeSigner(this.builder, this.input.wallet);
    const [live, reading] = await Promise.all([this.current("position", position.utxo), this.oracle.tradingPrice()]);
    if (!liquidation && live.trader !== signer.key) throw new Error("Only the trader can close this position.");
    if (liquidation && !isLiquidatable(live, reading.price, usd!.maintenanceBps)) {
      throw new Error("This position remains above its maintenance margin at the current price.");
    }
    const split = settlePosition(live, reading.price, usd ? "usd" : "ada");
    return this.finishPosition(live, signer, liquidation ? 4 : 3, split, [signer.key], pricingParts(reading));
  }

  async refundPosition(position: Position): Promise<BuiltTx> {
    if (!this.deployment.usd) throw new Error("Mutual refunds apply to USD markets.");
    const { signer, live } = await this.refundContext(position);
    return this.finishPosition(live, signer, 5, { trader: live.margin, lp: live.reserve }, [live.trader, live.lp]);
  }

  async exitOnOutage(position: Position): Promise<BuiltTx> {
    if (!this.deployment.usd) throw new Error("Outage refunds apply to USD markets.");
    const [{ signer, live }, proof] = await Promise.all([this.refundContext(position), this.oracle.outageProof()]);
    return this.finishPosition(live, signer, 6, { trader: live.margin, lp: live.reserve }, [signer.key], [
      referenceInput({ utxo: proof.utxo }), validity(proof.range),
    ]);
  }

  private async refundContext(position: Position) {
    const [signer, live] = await Promise.all([
      activeSigner(this.builder, this.input.wallet), this.current("position", position.utxo),
    ]);
    if (signer.key !== live.trader && signer.key !== live.lp) {
      throw new Error("Only the trader or LP may request a refund for this position.");
    }
    return { signer, live };
  }

  private async finishPosition(
    live: Position, signer: Signer, action: number, split: Pick<Settlement, "trader" | "lp">,
    signers: string[], references: TxPart[] = [],
  ): Promise<BuiltTx> {
    const payouts = new Map([[live.trader, split.trader]]);
    payouts.set(live.lp, (payouts.get(live.lp) ?? 0n) + split.lp);
    return this.builder.build([
      ...[...new Set(signers)].map((keyHash) => guard.pubKey({ keyHash })), ...references,
      spend.plutus({ utxo: live.utxo, script: this.script, redeemer: { data: mConStr(action, []) } }),
      ...await this.payoutParts(payouts, signer),
    ], { payer: signer.wallet });
  }
}
