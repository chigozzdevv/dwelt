import {
  type Assets, type BuiltTx, core, type Data, deserializeAddress, guard, KoiosProvider, mConStr, mConStr0,
  mConStr1, mConStr2, mint, minCoin, networkConfig, output, referenceInput,
  resolveScriptHash, serializeData, spend, TxBuilder, type TxPart,
  type UTxO, validity,
} from "@meshsdk/core";

import { scriptFromBlueprint } from "./blueprint.js";
import { asBytes, asInt, constructorOf, decodeData, fieldsOf } from "./data.js";
import { activeSigner, type MarketInput, type Signer, validityAtTip } from "./ledger.js";
import { DweltOracle, type NativeFeedDeployment } from "./oracle.js";
import { ADA, assetData, PRICE_SCALE, sameAsset } from "./pool.js";
import { anchorOk } from "./pricing.js";

const BPS = 10_000n;
const ID_LIMIT = 1n << 64n;
const POOL_NAME = "504f4f4c";
const VALIDITY_MS = 90_000;
const keyHash = /^[0-9a-f]{56}$/;
const hash = /^[0-9a-f]{64}$/;
const tokenName = /^(?:[0-9a-f]{2}){0,32}$/;

export const LENDING_RISK = Object.freeze({
  maxLtvBps: 6_000,
  liquidationLtvBps: 7_500,
  liquidationBonusBps: 500,
  originationFeeBps: 50,
  poolBuffer: 3_000_000n,
  receiptRent: 2_000_000n,
  loanRent: 2_000_000n,
});

export type LendingDeployment = {
  kind: "lending";
  network: string;
  seed: UTxO["input"];
  feed: NativeFeedDeployment;
  reporterKey?: string;
};
export type LendingPool = { utxo: UTxO; cash: bigint; debt: bigint; shares: bigint; nextId: bigint };
export type LendingReceipt = { utxo: UTxO; id: bigint; lender: string; shares: bigint };
export type LendingLoan = { utxo: UTxO; id: bigint; borrower: string; collateral: bigint; debt: bigint };
export type LendingSnapshot = { pool: LendingPool; receipts: LendingReceipt[]; loans: LendingLoan[] };
export type LendingSignedQuote = { price: bigint; observedAtMs: bigint; expiresAtMs: bigint; signature: string };

type PoolState = Omit<LendingPool, "utxo">;
type ReceiptState = Omit<LendingReceipt, "utxo">;
type LoanState = Omit<LendingLoan, "utxo">;
type LendingState = { kind: "pool"; state: LendingPool } | { kind: "receipt"; state: LendingReceipt } |
  { kind: "loan"; state: LendingLoan };
type StateByKind = { pool: LendingPool; receipt: LendingReceipt; loan: LendingLoan };
type Companion = LendingReceipt | LendingLoan;
type Label = "pool" | "receipt" | "loan";
type Index = (label: Label) => number;
type Payout = { key: string; ada: bigint; collateral?: bigint };
type WalletAddresses = { getUsedAddresses?(): Promise<string[]>; getUnusedAddresses?(): Promise<string[]> };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function matches(value: unknown, regex: RegExp): value is string {
  return typeof value === "string" && regex.test(value);
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function seedRef(value: unknown): value is UTxO["input"] {
  const { txHash, outputIndex } = record(value);
  return matches(txHash, hash) && integer(outputIndex, 0);
}

function lendingFeed(value: unknown): value is NativeFeedDeployment {
  const feed = record(value);
  const settings = record(feed.settings);
  const source = record(feed.source);
  const base = record(source.base);
  const quote = record(source.quote);
  return feed.feedVersion === "native" && feed.usd === undefined &&
    typeof feed.network === "string" && ["preprod", "preview", "mainnet", "devnet"].includes(feed.network) &&
    matches(feed.feedName, keyHash) && typeof feed.poolAddress === "string" && feed.poolAddress.length > 0 &&
    typeof feed.baseSymbol === "string" && feed.baseSymbol.length > 0 && integer(feed.baseDecimals, 0, 30) &&
    integer(feed.windowMs, 1) && integer(feed.maxStalenessMs, 1) && integer(feed.warmup, 1, 36) &&
    matches(base.policyId, keyHash) && matches(base.tokenName, tokenName) &&
    quote.policyId === ADA.policyId && quote.tokenName === ADA.tokenName &&
    matches(source.poolScriptHash, keyHash) && matches(source.authPolicy, keyHash) && matches(source.authName, tokenName) &&
    (source.lpName === null || matches(source.lpName, tokenName)) &&
    seedRef(settings.seedUtxo) && matches(settings.authKeyHash, keyHash) && integer(settings.applyDelay, 0);
}

export function parseLendingDeployment(value: unknown): LendingDeployment {
  const { kind, network, seed, feed, reporterKey } = record(value);
  if (kind !== "lending" || !lendingFeed(feed) || network !== feed.network || !seedRef(seed) ||
      (reporterKey !== undefined && !matches(reporterKey, hash))) {
    throw new Error("Invalid lending deployment. It must pin a native collateral/ADA feed on its recorded network.");
  }
  return { kind, network, seed, feed, reporterKey };
}

export function quoteSupply(pool: Pick<LendingPool, "cash" | "debt" | "shares">, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const assets = pool.cash + pool.debt;
  if (pool.shares === 0n && assets === 0n) return amount;
  return assets > 0n ? amount * pool.shares / assets : 0n;
}

export function quoteWithdrawal(pool: Pick<LendingPool, "cash" | "debt" | "shares">, shares: bigint): bigint {
  return pool.shares > 0n && shares > 0n ? shares * (pool.cash + pool.debt) / pool.shares : 0n;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export function quoteBorrow(debt: bigint): { fee: bigint; received: bigint } {
  const fee = debt > 0n ? ceilDiv(debt * BigInt(LENDING_RISK.originationFeeBps), BPS) : 0n;
  return { fee, received: debt - fee };
}

export function collateralValue(collateral: bigint, price: bigint): bigint {
  return collateral * price / PRICE_SCALE;
}

export function maximumDebt(collateral: bigint, price: bigint): bigint {
  return collateral * price * BigInt(LENDING_RISK.maxLtvBps) / (PRICE_SCALE * BPS);
}

export function quoteLiquidation(loan: Pick<LendingLoan, "collateral" | "debt">, price: bigint) {
  const { collateral, debt } = loan;
  const eligible = price > 0n && debt > 0n && collateral > 0n &&
    debt * PRICE_SCALE * BPS >= collateral * price * BigInt(LENDING_RISK.liquidationLtvBps);
  const gross = debt * (BPS + BigInt(LENDING_RISK.liquidationBonusBps)) * PRICE_SCALE;
  const unit = price * BPS;
  const target = eligible ? ceilDiv(gross, unit) : 0n;
  const seized = target < collateral ? target : collateral;
  const recovery = !eligible ? 0n : target <= collateral ? debt
    : collateral * unit / ((BPS + BigInt(LENDING_RISK.liquidationBonusBps)) * PRICE_SCALE);
  return { eligible, recovery, writeOff: eligible ? debt - recovery : 0n, seized, returned: collateral - seized };
}

export function lendingQuotePayload(policyId: string, quote: Omit<LendingSignedQuote, "signature">): string {
  if (!keyHash.test(policyId)) throw new Error("A lending market policy must be a 28-byte hash.");
  const domain = "6477656c742f6c656e64696e672f7631";
  return serializeData(mConStr0([domain, policyId, quote.price, quote.observedAtMs, quote.expiresAtMs]), "Mesh");
}

function sideName(kind: "receipt" | "loan", id: bigint): string {
  if (typeof id !== "bigint" || id < 0n || id >= ID_LIMIT) {
    throw new Error("Lending state ID must be an unsigned 64-bit integer.");
  }
  return (kind === "receipt" ? "52" : "4c") + id.toString(16).padStart(16, "0");
}

function exactValue(utxo: UTxO, expected: Assets): boolean {
  const amounts = utxo.output.amount;
  return amounts.length === Object.keys(expected).length && Object.entries(expected).every(([unit, quantity]) =>
    amounts.some(asset => asset.unit === unit && BigInt(asset.quantity) === quantity));
}

export class DweltLending {
  readonly deployment: LendingDeployment;
  readonly oracle: DweltOracle;
  readonly address: string;
  readonly policyId: string;
  readonly poolUnit: string;
  readonly collateralUnit: string;
  private readonly builder: TxBuilder;
  private readonly script;
  private readonly networkId: 0 | 1;

  constructor(private readonly input: MarketInput & { deployment: LendingDeployment }) {
    this.deployment = parseLendingDeployment(input.deployment);
    const { feed, network, seed, reporterKey } = this.deployment;
    const selected = typeof input.network === "string" ? input.network : input.network.name;
    if (network !== selected) throw new Error("The lending deployment belongs to another network.");
    this.networkId = networkConfig(input.network).networkId;
    this.builder = new TxBuilder(input);
    this.oracle = new DweltOracle({ ...input, deployment: feed });
    this.script = scriptFromBlueprint("lending.spend", [mConStr0([
      mConStr0([seed.txHash, seed.outputIndex]), this.oracle.policyId, feed.feedName, assetData(feed.source.base),
      feed.windowMs, feed.maxStalenessMs, feed.warmup, reporterKey ? mConStr0([reporterKey]) : mConStr1([]),
    ])]);
    this.address = this.builder.scriptAddress(this.script);
    this.policyId = resolveScriptHash(this.script.code, this.script.version);
    this.poolUnit = this.policyId + POOL_NAME;
    this.collateralUnit = feed.source.base.policyId + feed.source.base.tokenName;
  }

  private decode(utxo: UTxO): LendingState | undefined {
    if (utxo.output.address !== this.address || !utxo.output.plutusData || utxo.output.scriptRef || utxo.output.scriptHash ||
        !utxo.output.amount.some(asset => asset.unit.startsWith(this.policyId) && asset.quantity === "1")) return undefined;
    try {
      const datum = decodeData(utxo.output.plutusData);
      const variant = constructorOf(datum);
      if (variant === 0) {
        const [cash, debt, shares, nextId] = fieldsOf(datum, 0, 4).map(asInt);
        if (cash < 0n || debt < 0n || shares < 0n || nextId < 0n || nextId > ID_LIMIT ||
            (shares === 0n && cash + debt !== 0n) ||
            !exactValue(utxo, { lovelace: cash + LENDING_RISK.poolBuffer, [this.poolUnit]: 1n })) return undefined;
        return { kind: "pool", state: { utxo, cash, debt, shares, nextId } };
      }
      if (variant === 1) {
        const [rawId, rawLender, rawShares] = fieldsOf(datum, 1, 3);
        const id = asInt(rawId), lender = asBytes(rawLender), shares = asInt(rawShares);
        if (!keyHash.test(lender) || shares <= 0n ||
            !exactValue(utxo, { lovelace: LENDING_RISK.receiptRent, [this.policyId + sideName("receipt", id)]: 1n })) {
          return undefined;
        }
        return { kind: "receipt", state: { utxo, id, lender, shares } };
      }
      const [rawId, rawBorrower, rawCollateral, rawDebt] = fieldsOf(datum, 2, 4);
      const id = asInt(rawId), borrower = asBytes(rawBorrower), collateral = asInt(rawCollateral), debt = asInt(rawDebt);
      if (!keyHash.test(borrower) || collateral <= 0n || debt <= 0n || !exactValue(utxo, {
        lovelace: LENDING_RISK.loanRent, [this.policyId + sideName("loan", id)]: 1n, [this.collateralUnit]: collateral,
      })) return undefined;
      return { kind: "loan", state: { utxo, id, borrower, collateral, debt } };
    } catch {
      return undefined;
    }
  }

  private async find<K extends LendingState["kind"]>(kind: K, name: string): Promise<StateByKind[K] | undefined> {
    const states = await this.input.provider.fetchAddressUTxOs(this.address, this.policyId + name);
    if (states.length === 0) return undefined;
    const matches = states.map(utxo => this.decode(utxo)).filter(
      (record): record is Extract<LendingState, { kind: K }> => record?.kind === kind &&
        record.state.utxo.output.amount.some(asset => asset.unit === this.policyId + name),
    );
    if (matches.length !== 1) throw new Error(`Expected one authenticated lending ${kind} output.`);
    return matches[0].state as StateByKind[K];
  }

  findPool(): Promise<LendingPool | undefined> {
    return this.find("pool", POOL_NAME);
  }

  private async pool(): Promise<LendingPool> {
    const state = await this.findPool();
    if (!state) throw new Error("The configured lending pool NFT is missing.");
    return state;
  }

  private async companion<K extends "receipt" | "loan">(kind: K, id: bigint): Promise<StateByKind[K]> {
    const state = await this.find(kind, sideName(kind, id));
    if (!state) throw new Error(`This lending ${kind} is closed or not yet indexed. Refresh the pool.`);
    return state;
  }

  async snapshot(): Promise<LendingSnapshot> {
    const raw = await this.input.provider.fetchAddressUTxOs(this.address);
    const states = raw.flatMap(utxo => this.decode(utxo) ?? []);
    const pools = states.flatMap(entry => entry.kind === "pool" ? [entry.state] : []);
    if (pools.length !== 1) throw new Error("Expected one authenticated lending pool output.");
    const pool = pools[0];
    const receipts = states.flatMap(entry => entry.kind === "receipt" ? [entry.state] : []);
    const loans = states.flatMap(entry => entry.kind === "loan" ? [entry.state] : []);
    if (receipts.reduce((total, receipt) => total + receipt.shares, 0n) !== pool.shares ||
        loans.reduce((total, loan) => total + loan.debt, 0n) !== pool.debt ||
        new Set([...receipts, ...loans].map(state => state.id.toString())).size !== receipts.length + loans.length ||
        [...receipts, ...loans].some(state => state.id >= pool.nextId)) {
      throw new Error("The indexer has not returned a consistent lending snapshot. Try refreshing.");
    }
    const compare = (a: Companion, b: Companion) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    return { pool, receipts: receipts.sort(compare), loans: loans.sort(compare) };
  }

  readPrice() {
    return this.oracle.read();
  }

  private paymentAddress(raw: string): { address: string; key: string } | undefined {
    const parsed = core.Address.fromString(raw);
    if (!parsed || parsed.asByron() || parsed.asReward() || parsed.getNetworkId() !== this.networkId) return undefined;
    const address = parsed.toBech32();
    const key = deserializeAddress(address).pubKeyHash;
    return key ? { address, key } : undefined;
  }

  private async account() {
    const wallet = this.input.wallet as (NonNullable<MarketInput["wallet"]> & WalletAddresses) | undefined;
    if (!wallet) throw new Error("Connect a wallet to use lending.");
    const [{ changeAddress, utxos }, used, unused] = await Promise.all([
      this.builder.readPayer(wallet), wallet.getUsedAddresses?.().catch(() => []), wallet.getUnusedAddresses?.().catch(() => []),
    ]);
    const key = this.paymentAddress(changeAddress)?.key;
    if (!key) throw new Error("The wallet has no payment key at its change address.");
    const addresses = new Map([[key, changeAddress]]);
    for (const raw of [...utxos.map(utxo => utxo.address), ...(used ?? []), ...(unused ?? [])]) {
      const owned = this.paymentAddress(raw);
      if (owned && !addresses.has(owned.key)) addresses.set(owned.key, owned.address);
    }
    return { signer: { key, address: changeAddress, wallet }, addresses, utxos };
  }

  private async signerFor(owner: string, error: string, allowThirdParty = false): Promise<Signer> {
    const { signer, addresses } = await this.account();
    const address = addresses.get(owner);
    if (address) return { ...signer, key: owner, address };
    if (allowThirdParty) return signer;
    throw new Error(error);
  }

  async walletBalances() {
    const { signer, addresses, utxos } = await this.account();
    const lovelace = utxos.reduce((amount, utxo) => amount + utxo.value.lovelace, 0n);
    const collateral = utxos.reduce((amount, utxo) => amount + (utxo.value[this.collateralUnit] ?? 0n), 0n);
    return { key: signer.key, keys: [...addresses.keys()], lovelace, collateral };
  }

  private poolOutput({ cash, debt, shares, nextId }: PoolState) {
    return output({ label: "pool", address: this.address,
      value: { lovelace: cash + LENDING_RISK.poolBuffer, [this.poolUnit]: 1n },
      datum: { type: "inline", data: mConStr0([cash, debt, shares, nextId]) },
    });
  }

  private receiptOutput({ id, lender, shares }: ReceiptState) {
    return output({ label: "receipt", address: this.address,
      value: { lovelace: LENDING_RISK.receiptRent, [this.policyId + sideName("receipt", id)]: 1n },
      datum: { type: "inline", data: mConStr1([id, lender, shares]) },
    });
  }

  private loanOutput({ id, borrower, collateral, debt }: LoanState) {
    return output({ label: "loan", address: this.address,
      value: { lovelace: LENDING_RISK.loanRent, [this.policyId + sideName("loan", id)]: 1n, [this.collateralUnit]: collateral },
      datum: { type: "inline", data: mConStr2([id, borrower, collateral, debt]) },
    });
  }

  private mintState(kind: "receipt" | "loan", id: bigint, quantity: 1n | -1n) {
    return mint.plutus({ script: this.script, assets: { [sideName(kind, id)]: quantity }, redeemer: { data: mConStr1([]) } });
  }

  private async transition(signer: Signer, pool: LendingPool, updated: PoolState, redeemer: (index: Index) => Data,
    parts: TxPart[], companion?: Companion) {
    const bounds = parts.some(part => part.kind === "validity") ? undefined
      : validity(await validityAtTip(this.input, VALIDITY_MS));
    return this.builder.build([
      guard.pubKey({ keyHash: signer.key }), bounds,
      spend.plutus({ utxo: pool.utxo, script: this.script, redeemer: { data: tx => redeemer(label => tx.output(label)) } }),
      companion && spend.plutus({ utxo: companion.utxo, script: this.script, redeemer: { data: mConStr(7, []) } }),
      this.poolOutput(updated), ...parts,
    ], { payer: signer.wallet });
  }

  private async payoutAddress(key: string, origin?: UTxO) {
    if (!origin) throw new Error("The original lending state is required to find its owner’s payout address.");
    const { provider } = this.input;
    const koios = provider instanceof KoiosProvider;
    const addressIn = async (hash: string): Promise<string | undefined> => {
      const reply: unknown = koios
        ? await provider.post("tx_info", { _tx_hashes: [hash], _inputs: true })
        : await provider.get(`txs/${hash}/utxos`);
      const info = record(koios && Array.isArray(reply) ? reply.length === 1 ? reply[0] : undefined : reply);
      if (koios && info.tx_hash !== hash) return undefined;
      const entries = [info.outputs, info.inputs].flatMap(rows => Array.isArray(rows) ? rows : []);
      return entries.flatMap(row => {
        const entry = record(row);
        const raw = koios ? record(entry.payment_addr).bech32 : entry.address;
        const recipient = typeof raw === "string" ? this.paymentAddress(raw) : undefined;
        return recipient?.key === key ? [recipient.address] : [];
      })[0];
    };
    const current = await addressIn(origin.input.txHash);
    if (current) return current;
    const marker = origin.output.amount.find(asset => asset.unit.startsWith(this.policyId) && asset.quantity === "1");
    const rows = marker && await provider.get(`assets/${marker.unit}/transactions?order=asc&count=1&page=1`);
    const first = Array.isArray(rows) && record(rows[0]).tx_hash;
    const address = matches(first, hash) && first !== origin.input.txHash ? await addressIn(first) : undefined;
    if (!address) throw new Error("The indexer did not return a wallet address for the original lending owner.");
    return address;
  }

  private async payouts(signer: Signer, requests: Payout[], origin?: UTxO) {
    const amounts = new Map<string, { ada: bigint; collateral: bigint }>();
    for (const request of requests) {
      const previous = amounts.get(request.key);
      amounts.set(request.key, { ada: request.ada + (previous?.ada ?? 0n),
        collateral: (request.collateral ?? 0n) + (previous?.collateral ?? 0n) });
    }
    const payments = [...amounts].filter(([, { ada, collateral }]) => ada > 0n || collateral > 0n);
    const [params, addresses] = await Promise.all([
      this.input.provider.fetchProtocolParameters(Number.NaN),
      Promise.all(payments.map(([key]) => key === signer.key ? signer.address : this.payoutAddress(key, origin))),
    ]);
    return payments.map(([, { ada, collateral }], index) => {
      const address = addresses[index];
      const value = collateral > 0n ? { lovelace: ada > 0n ? ada : 1n, [this.collateralUnit]: collateral } : { lovelace: ada };
      const part = output({ address, value });
      const minimum = minCoin(part, params);
      return minimum > ada ? output({ address, value: { ...value, lovelace: minimum } }) : part;
    });
  }

  async bootstrap(): Promise<BuiltTx> {
    const signer = await activeSigner(this.builder, this.input.wallet);
    const { seed } = this.deployment;
    const payer = await this.builder.readPayer(signer.wallet);
    const input = payer.utxos.find(utxo => utxo.txHash === seed.txHash && utxo.outputIndex === seed.outputIndex);
    if (!input) throw new Error("The saved lending bootstrap seed is no longer in this wallet.");
    const range = await validityAtTip(this.input, VALIDITY_MS);
    return this.builder.build([
      spend.pubKey({ utxo: input }), guard.pubKey({ keyHash: signer.key }), validity(range),
      mint.plutus({ script: this.script, assets: { [POOL_NAME]: 1n },
        redeemer: { data: tx => mConStr0([tx.output("pool")]) },
      }),
      this.poolOutput({ cash: 0n, debt: 0n, shares: 0n, nextId: 0n }),
    ], { payer: signer.wallet });
  }

  async supply(amount: bigint): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("Supply a positive amount of lovelace.");
    const [signer, pool] = await Promise.all([activeSigner(this.builder, this.input.wallet), this.pool()]);
    const shares = quoteSupply(pool, amount), id = pool.nextId;
    if (shares <= 0n) throw new Error("This deposit would mint no shares. Close any worthless receipts before recapitalizing an empty pool.");
    const updated = { ...pool, cash: pool.cash + amount, shares: pool.shares + shares, nextId: id + 1n };
    return this.transition(signer, pool, updated, ix => mConStr0([signer.key, amount, ix("pool"), ix("receipt")]),
      [this.mintState("receipt", id, 1n), this.receiptOutput({ id, lender: signer.key, shares })]);
  }

  async withdraw(receipt: LendingReceipt | bigint, shares: bigint): Promise<BuiltTx> {
    const id = typeof receipt === "bigint" ? receipt : receipt.id;
    const [pool, live] = await Promise.all([this.pool(), this.companion("receipt", id)]);
    if (shares <= 0n || shares > live.shares || shares > pool.shares) throw new Error("Choose a positive number of shares held by the receipt.");
    const abandoned = pool.cash + pool.debt === 0n && shares === live.shares;
    const signer = await this.signerFor(live.lender, "Only this receipt’s lender can withdraw its shares.", abandoned);
    const payout = quoteWithdrawal(pool, shares);
    if (payout > pool.cash) throw new Error("The pool does not have enough available ADA for this withdrawal.");
    const remaining = live.shares - shares;
    if (payout === 0n && remaining > 0n) throw new Error("A partial withdrawal must pay at least one lovelace.");
    const updated = { ...pool, cash: pool.cash - payout, shares: pool.shares - shares };
    const payouts = await this.payouts(signer,
      [{ key: live.lender, ada: payout + (remaining === 0n ? LENDING_RISK.receiptRent : 0n) }], live.utxo);
    return this.transition(signer, pool, updated,
      ix => mConStr1([shares, ix("pool"), remaining > 0n ? mConStr0([ix("receipt")]) : mConStr1([])]),
      [remaining > 0n ? this.receiptOutput({ ...live, shares: remaining }) : this.mintState("receipt", id, -1n), ...payouts], live);
  }

  async borrow(debt: bigint, collateral: bigint): Promise<BuiltTx> {
    const { received } = quoteBorrow(debt);
    if (received <= 0n || collateral <= 0n) throw new Error("Borrowing needs collateral and positive proceeds after the origination fee.");
    const [signer, pool, mark] = await Promise.all([
      activeSigner(this.builder, this.input.wallet), this.pool(), this.oracle.tradingPrice(),
    ]);
    if (debt > pool.cash) throw new Error("This loan exceeds the pool’s available ADA.");
    if (debt > maximumDebt(collateral, mark.price)) throw new Error("This loan exceeds the 60% loan-to-value limit.");
    const id = pool.nextId, loan = { id, borrower: signer.key, collateral, debt };
    const updated = { ...pool, cash: pool.cash - received, debt: pool.debt + debt, nextId: id + 1n };
    return this.transition(signer, pool, updated, ix => mConStr2([signer.key, debt, collateral, ix("pool"), ix("loan")]), [
      referenceInput({ utxo: mark.utxo }), validity(mark.range), this.mintState("loan", id, 1n), this.loanOutput(loan),
      ...await this.payouts(signer, [{ key: signer.key, ada: received }]),
    ]);
  }

  async repay(loan: LendingLoan | bigint, amount: bigint): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("Repay a positive amount of lovelace.");
    const id = typeof loan === "bigint" ? loan : loan.id;
    const [pool, live] = await Promise.all([this.pool(), this.companion("loan", id)]);
    const signer = await this.signerFor(live.borrower, "Only this loan’s borrower can repay it.");
    if (amount > live.debt || amount > pool.debt) throw new Error("The repayment exceeds the outstanding debt.");
    const debt = live.debt - amount;
    const updated = { ...pool, cash: pool.cash + amount, debt: pool.debt - amount };
    const parts = debt > 0n ? [this.loanOutput({ ...live, debt })] : [
      this.mintState("loan", id, -1n),
      ...await this.payouts(signer, [{ key: live.borrower, ada: LENDING_RISK.loanRent, collateral: live.collateral }]),
    ];
    return this.transition(signer, pool, updated,
      ix => mConStr(3, [amount, ix("pool"), debt > 0n ? mConStr0([ix("loan")]) : mConStr1([])]), parts, live);
  }

  async adjustCollateral(loan: LendingLoan | bigint, change: bigint): Promise<BuiltTx> {
    if (change === 0n) throw new Error("Enter a nonzero collateral adjustment.");
    const id = typeof loan === "bigint" ? loan : loan.id;
    const [pool, live] = await Promise.all([this.pool(), this.companion("loan", id)]);
    const signer = await this.signerFor(live.borrower, "Only this loan’s borrower can adjust its collateral.");
    const collateral = live.collateral + change;
    if (collateral <= 0n) throw new Error("The loan must retain positive collateral.");
    const parts: TxPart[] = [this.loanOutput({ ...live, collateral })];
    if (change < 0n) {
      const mark = await this.oracle.tradingPrice();
      if (live.debt > maximumDebt(collateral, mark.price)) {
        throw new Error("Withdrawing this collateral would exceed the 60% loan-to-value limit.");
      }
      parts.push(referenceInput({ utxo: mark.utxo }), validity(mark.range),
        ...await this.payouts(signer, [{ key: live.borrower, ada: 0n, collateral: -change }]));
    }
    return this.transition(signer, pool, pool,
      ix => mConStr(change > 0n ? 4 : 5, [change > 0n ? change : -change, ix("pool"), ix("loan")]), parts, live);
  }

  async liquidate(loan: LendingLoan | bigint, quote?: LendingSignedQuote): Promise<BuiltTx> {
    const id = typeof loan === "bigint" ? loan : loan.id;
    const [signer, pool, live, mark] = await Promise.all([
      activeSigner(this.builder, this.input.wallet), this.pool(), this.companion("loan", id),
      this.oracle.tradingPrice({ maxUntilMs: quote?.expiresAtMs }),
    ]);
    const { eligible, recovery, seized, returned } = quoteLiquidation(live, mark.price);
    if (!eligible) throw new Error("This loan is below the 75% liquidation threshold.");
    if (live.debt > pool.debt) throw new Error("The indexer has not returned a consistent lending snapshot.");
    if (quote) {
      if (!this.deployment.reporterKey || !/^[0-9a-f]{128}$/.test(quote.signature) ||
          quote.observedAtMs <= 0n || quote.observedAtMs > BigInt(mark.range.from) ||
          quote.expiresAtMs <= quote.observedAtMs || quote.expiresAtMs < BigInt(mark.range.until) ||
          quote.expiresAtMs - quote.observedAtMs > 120_000n ||
          !quoteLiquidation(live, quote.price).eligible) {
        throw new Error("The signed quote does not cover this market, validity window and liquidation threshold.");
      }
      if (!anchorOk(quote.price, { twap: mark.price }, 500)) {
        throw new Error("The signed quote exceeds the allowed deviation from the native price.");
      }
    }
    const signed = quote ? mConStr0([mConStr0([quote.price, quote.observedAtMs, quote.expiresAtMs, quote.signature])]) : mConStr1([]);
    const updated = { ...pool, cash: pool.cash + recovery, debt: pool.debt - live.debt };
    return this.transition(signer, pool, updated, ix => mConStr(6, [signer.key, ix("pool"), signed]), [
      referenceInput({ utxo: mark.utxo }), validity(mark.range), this.mintState("loan", id, -1n),
      ...await this.payouts(signer, [
        { key: signer.key, ada: 0n, collateral: seized },
        { key: live.borrower, ada: LENDING_RISK.loanRent, collateral: returned },
      ], live.utxo),
    ], live);
  }
}

export async function bootstrapLending(input: MarketInput, feed: NativeFeedDeployment,
  options: { seed?: UTxO["input"]; reporterKey?: string } = {},
): Promise<{ built: BuiltTx; deployment: LendingDeployment }> {
  if (!lendingFeed(feed) || !sameAsset(feed.source.quote, ADA)) throw new Error("Lending requires a native collateral/ADA feed.");
  const builder = new TxBuilder(input);
  const signer = await activeSigner(builder, input.wallet);
  const payer = await builder.readPayer(signer.wallet);
  const seed = options.seed ?? payer.utxos.find(utxo => utxo.value.lovelace > LENDING_RISK.poolBuffer);
  if (!seed) throw new Error("Fund the wallet before creating the lending pool.");
  const deployment = parseLendingDeployment({ kind: "lending", network: feed.network, feed,
    seed: { txHash: seed.txHash, outputIndex: seed.outputIndex }, reporterKey: options.reporterKey });
  const built = await new DweltLending({ ...input, deployment }).bootstrap();
  return { built, deployment };
}
