# Dwelt

**Dwelt is an on-chain price oracle for Cardano native assets.**

Dwelt verifies pool reserves on Cardano and records prices in ADA. Smart contracts can use the time-weighted average price (TWAP) to value collateral, check signed quotes or settle markets.

On Cardano Preprod, two lending markets use Dwelt to set borrowing limits for **tMIN** and **tUSDM**.

[![Developer quickstart](https://img.shields.io/badge/Developer_quickstart-126B56)](#developer-quickstart)
[![Protocol specification](https://img.shields.io/badge/Protocol_specification-343E4A)](spec/dwelt.md)
[![Proof of execution](https://img.shields.io/badge/Proof_of_execution-343E4A)](#proof-of-execution)
[![Preprod contracts](https://img.shields.io/badge/Preprod_contracts-343E4A)](#preprod-contracts)
[![Run locally](https://img.shields.io/badge/Run_locally-343E4A)](#run-locally)
[![Testing](https://img.shields.io/badge/Testing-343E4A)](#testing)

## How it works

1. **Observe.** Anyone can submit an observation. Dwelt verifies pool identities and reserves on-chain. [Composite feeds](spec/dwelt.md#composite-feeds) require sufficient liquidity, recent reserve changes and price agreement.
2. **Confirm.** A median filter dampens isolated spikes. After warm-up, Preprod feeds limit price moves to 0.5% per minute.
3. **Read.** Both lending markets request a 30-minute TWAP. They reject a price if the last observation will be over six minutes old when the transaction expires.

## Developer quickstart

Subscribe to **tMIN/ADA** or **tUSDM/ADA** on Preprod. Both feeds are shared. Reading them requires no wallet, keeper or new deployment.

Try the [hosted feed registry](https://dwelt.trydepth.xyz/v1/feeds) or [read tUSDM/ADA](https://dwelt.trydepth.xyz/v1/feeds/tUSDM-ADA). To build the SDK from this checkout, run `just -f off-chain/Justfile sdk` with Node.js 22.12+ and npm. In your app, install it with `npm install /path/to/dwelt/off-chain/dist/chigozzdev-dwelt-sdk-0.1.0.tgz`.

```ts
import { Dwelt } from "@chigozzdev/dwelt-sdk";

const dwelt = new Dwelt({ network: "preprod" });
const unsubscribe = dwelt.subscribe("tUSDM/ADA", reading => {
  if (reading.status === "live") console.log(reading.price, "ADA per tUSDM");
  else console.log(reading.status);
}, { onError: console.error });
```

The subscription sends the current reading first. Call `unsubscribe()` when the view closes. For a single read, use `await dwelt.getPrice("tUSDM/ADA")`. For the latest 100 confirmed points, use `await dwelt.getHistory("tUSDM/ADA")`.

For composite feeds use `new Dwelt({ network: "preprod", version: "v2" })`. [USDCx/ADA](https://dwelt.trydepth.xyz/v2/feeds/USDCx-ADA) checks Minswap V2 and SundaeSwap V3. A suspended reading includes the pool checks and returns `null` for the price.

## Proof of execution

Each Cardano Preprod pool received **500 test ADA**. One borrower opened **three loans totaling 77 test ADA**.

| Operation | tMIN/ADA | tUSDM/ADA |
| --- | --- | --- |
| Register feed | [0eb58bc3…aea215dc](https://preprod.cardanoscan.io/transaction/0eb58bc3fd8e1f816f07ef8e41404953458a230268abed16cd498451aea215dc) | [3eef5f15…8c2a94a8](https://preprod.cardanoscan.io/transaction/3eef5f15fbc5a2d4e5bb57415b1f06798f2e5e696746bc1cdbcde4ce8c2a94a8) |
| Publish observation | [c4e1402e…778ecbbc](https://preprod.cardanoscan.io/transaction/c4e1402e2c9304d940b58b5708168149a0a80cf197e01f2303d0d870778ecbbc) | [0bb76a15…57dc148b](https://preprod.cardanoscan.io/transaction/0bb76a15fe0b0fb24beeea8752c9b3c3cedaa539d7b86b07e97228f357dc148b) |
| Create lending pool | [55402185…d7f73296](https://preprod.cardanoscan.io/transaction/554021850e2bb00acb23f4a3ddcecb1f3a2a04216905aee32fee2a4ed7f73296) | [8828bbc7…bfc18cff](https://preprod.cardanoscan.io/transaction/8828bbc7e10faeac498ba500c3060fd5910c170ba31fe66c65f1660abfc18cff) |

| Market | Supplied | Transaction hash |
| --- | ---: | --- |
| tMIN/ADA | 60 ADA | [c1369302…839f0781](https://preprod.cardanoscan.io/transaction/c136930266ce8eb02d2a37ca2fb976c39cf8242568e13a1066064cc3839f0781) |
| tMIN/ADA | 60 ADA | [9f79f8de…b804be38](https://preprod.cardanoscan.io/transaction/9f79f8de5cc73a0e4cc2d6c9eddaa3d8da8b4fd6f6f65f2e182ab796b804be38) |
| tMIN/ADA | 380 ADA | [5650a4d9…d2e8d9c2](https://preprod.cardanoscan.io/transaction/5650a4d9ca6fae11d0a61436270c4f1d2c8a01e749abe0609cb2ce38d2e8d9c2) |
| tUSDM/ADA | 120 ADA | [d3fc65e8…b5723cbf](https://preprod.cardanoscan.io/transaction/d3fc65e819f49f1803855ef4496632864ff4fa992fe459fd7ddcce28b5723cbf) |
| tUSDM/ADA | 380 ADA | [8faa6c0f…61b242e4](https://preprod.cardanoscan.io/transaction/8faa6c0f79a3bc6981bdea1db82f1ff2f4eea434f354df076938eb6561b242e4) |

| Collateral | Borrowed | Transaction hash |
| --- | ---: | --- |
| 8,000,000,000 tMIN | 40 ADA | [832d6ed9…e84154c4](https://preprod.cardanoscan.io/transaction/832d6ed93c1d0fe8cab3bd80c8b58c6540720fdc23e3ce4d4633a803e84154c4) |
| 36 tUSDM | 25 ADA | [5f13e2e4…549e8d4c](https://preprod.cardanoscan.io/transaction/5f13e2e40eb1029f1fc49adcb5a199d6d4a79e062d4f76d4225568f4549e8d4c) |
| 24 tUSDM | 12 ADA | [91232427…2a8168af](https://preprod.cardanoscan.io/transaction/91232427b4624da391bc99db679f490d5f46c004541b386c5a47b28b2a8168af) |

The borrower placed swap orders for both tokens in [f46fe905…698bd453](https://preprod.cardanoscan.io/transaction/f46fe9056b7dfd46a81b3692735edd64077c7e4fe79a7b4c249ca0c1698bd453). The 40 ADA loan paid out 39.8 ADA after the 0.5% origination fee.

### Local ledger tests

The [Yaci suite](off-chain/src/lending.integration.test.ts#L27-L33) runs each scenario twice on a temporary ledger, once for each market’s token precision.

| Operation | Result |
| --- | --- |
| [Supply and borrow](off-chain/src/lending.integration.test.ts#L79-L99) | Two 60 ADA deposits funded one 100 ADA loan. |
| [Withdraw liquidity](off-chain/src/lending.integration.test.ts#L112-L118) | A lender redeemed shares in two withdrawals. |
| [Repay](off-chain/src/lending.integration.test.ts#L101-L111) | The borrower repaid 20 ADA, then closed the loan. |
| [Adjust collateral](off-chain/src/lending.integration.test.ts#L102-L107) | The borrower withdrew excess collateral and added more. An unsafe withdrawal failed. |
| [Liquidate](off-chain/src/lending.integration.test.ts#L133-L158) | A sustained price drop made the loan eligible. The borrower received the remaining collateral. |
| [Resolve bad debt](off-chain/src/lending.integration.test.ts#L160-L181) | The pool recovered part of the debt and lenders absorbed the shortfall. |
| [Handle a stale feed](off-chain/src/lending.integration.test.ts#L122-L130) | Borrowing, collateral withdrawals and liquidation stopped. Repayment and top-ups succeeded. |

## Preprod contracts

| Market | Feed manifest | Lending manifest |
| --- | --- | --- |
| tMIN/ADA | [tMIN feed](deployments/preprod.json) | [tMIN pool](deployments/preprod-lending.json) |
| tUSDM/ADA | [tUSDM feed](deployments/preprod-tusdm.json) | [tUSDM pool](deployments/preprod-tusdm-lending.json) |

### Composite feeds

| Pair | Sources | Registration | Current reading |
| --- | --- | --- | --- |
| [tMIN/ADA](deployments/preprod-tmin-v2.json) | Minswap V2 | [`f9115db8`](https://preprod.cardanoscan.io/transaction/f9115db8a73b91b28208e302d8f1331f7340eaae84e6f331e7508699862e97d1) | [API](https://dwelt.trydepth.xyz/v2/feeds/tMIN-ADA) |
| [tUSDM/ADA](deployments/preprod-tusdm-v2.json) | Minswap V2 | [`0a1489f1`](https://preprod.cardanoscan.io/transaction/0a1489f100acd9c5b8f6a169a1d59342ab3c00224b001e7b31393f14efb0a78e) | [API](https://dwelt.trydepth.xyz/v2/feeds/tUSDM-ADA) |
| [USDCx/ADA](deployments/preprod-usdcx-v2.json) | Minswap V2 and SundaeSwap V3 | [`aaa7cb59`](https://preprod.cardanoscan.io/transaction/aaa7cb5935b30e3b9168d55c0e0c1128359e0cb89a67745eebc34ff0c333741e) | [API](https://dwelt.trydepth.xyz/v2/feeds/USDCx-ADA) |

The [V2 registry](https://dwelt.trydepth.xyz/v2/feeds) provides the address, policy ID and token name for each composite feed. Both lending markets pin their original feed identities. [USDCx in Borrow](http://127.0.0.1:5173/demo?pair=usdcx-ada-v2#borrow) is a read-only collateral preview.

### Native feeds, lending pools and Settings

| Contract | Script address and policy ID |
| --- | --- |
| tMIN/ADA | [`addr_test1wqu544qpttd042jp9v304acqhkucmypd5k3a9el45pam7zckz0jhp`](https://preprod.cardanoscan.io/address/addr_test1wqu544qpttd042jp9v304acqhkucmypd5k3a9el45pam7zckz0jhp)<br>`394ad4015adafaaa412b22faf700bdb98d902da5a3d2e7f5a07bbf0b` |
| tUSDM/ADA | [`addr_test1wplx5xscaue58rupm7lk4jaaqejggj5prl6ev7fg3emprysctzd5g`](https://preprod.cardanoscan.io/address/addr_test1wplx5xscaue58rupm7lk4jaaqejggj5prl6ev7fg3emprysctzd5g)<br>`7e6a1a18ef33438f81dfbf6acbbd0664844a811ff59679288e761192` |
| tMIN lending | [`addr_test1wrzfq368rwsdpc65shxchhh7ejzlpr2yzps6yheftq4vt3cjvsnpd`](https://preprod.cardanoscan.io/address/addr_test1wrzfq368rwsdpc65shxchhh7ejzlpr2yzps6yheftq4vt3cjvsnpd)<br>`c49047471ba0d0e35485cd8bdefecc85f08d441061a25f29582ac5c7` |
| tUSDM lending | [`addr_test1wzpt4cfpef3yv7hl8adx79esf724t65p9el4punqhehwaac295w4f`](https://preprod.cardanoscan.io/address/addr_test1wzpt4cfpef3yv7hl8adx79esf724t65p9el4punqhehwaac295w4f)<br>`82bae121ca62467aff3f5a6f17304f9555ea812e7f50f260be6eeef7` |
| tMIN Settings | [`addr_test1wq9tj986ckqf508ej4jt239ng0m0m0kr34mfa2hptrhm24c44anv8`](https://preprod.cardanoscan.io/address/addr_test1wq9tj986ckqf508ej4jt239ng0m0m0kr34mfa2hptrhm24c44anv8)<br>`0ab914fac5809a3cf99564b544b343f6fdbec38d769eaae158efb557` |
| tUSDM Settings | [`addr_test1wrhgwrlhm27p3cntx9hl7wwwsw85u4ap0wukla2nwezv93sn3sdxq`](https://preprod.cardanoscan.io/address/addr_test1wrhgwrlhm27p3cntx9hl7wwwsw85u4ap0wukla2nwezv93sn3sdxq)<br>`ee870ff7dabc18e26b316fff39ce838f4e57a17bb96ff5537644c2c6` |

Pin the full feed identity. Each feed NFT uses its own policy ID and the `feedName` in its manifest. The pool and Settings token names are `504f4f4c` and `73657474696e6773` in hex.

| Feed | Token name in hex |
| --- | --- |
| tMIN/ADA | `f9e524c1f215fd93408a393a6dab77096c1ee2cd4e5758b53e79640b` |
| tUSDM/ADA | `d1eb024fb55be98ec94c8042ee86e0a078c827bc033a9ab33a7c6280` |

### Signed price reports

These [publisher-signed reports](spec/dwelt.md#signed-reports) use off-chain sources. The lending pools use only the native feeds above.

| Contract | Script address and policy ID |
| --- | --- |
| ADA/USD | [`addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6`](https://preprod.cardanoscan.io/address/addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6)<br>`01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6` |
| BTC/USD | [`addr_test1wretlm20r9j82skjuj2ugknjea50d6psyc346psuddhxnhgzt75g9`](https://preprod.cardanoscan.io/address/addr_test1wretlm20r9j82skjuj2ugknjea50d6psyc346psuddhxnhgzt75g9)<br>`f2bfed4f19647542d2e495c45a72cf68f6e83026235d061c6b6e69dd` |
| ETH/USD | [`addr_test1wqqfx2x577wdjn30gduxnq50xqal66u7wpy308za6n60jusp3chvg`](https://preprod.cardanoscan.io/address/addr_test1wqqfx2x577wdjn30gduxnq50xqal66u7wpy308za6n60jusp3chvg)<br>`009328d4f79cd94e2f437869828f303bfd6b9e7049179c5dd4f4f972` |
| USDCx/USD | [`addr_test1wqkn0w53nut8m567m7u8y3d8rh8q8s55gsgmtrtth6qxlqc74v9jt`](https://preprod.cardanoscan.io/address/addr_test1wqkn0w53nut8m567m7u8y3d8rh8q8s55gsgmtrtth6qxlqc74v9jt)<br>`2d37ba919f167dd35edfb87245a71dce03c2944411b58d6bbe806f83` |
| NIGHT/ADA | [`addr_test1wzvrnj98caxpvms3qqtgrxmq68ueg0l9rsx7q84x3f8qz6s4gzc64`](https://preprod.cardanoscan.io/address/addr_test1wzvrnj98caxpvms3qqtgrxmq68ueg0l9rsx7q84x3f8qz6s4gzc64)<br>`9839c8a7c74c166e110016819b60d1f9943fe51c0de01ea68a4e016a` |

The [report catalogue](off-chain/scripts/preprod-feed.mjs) includes each token name, scale and maximum age.

## Run locally

Install [just](https://just.systems), [Aiken 1.1.24](https://aiken-lang.org) and Node.js 22.12+ with npm. Run from the repository root.

```sh
just build
cp -n off-chain/.env.example off-chain/.env.local
```

In `off-chain/.env.local`, keep `CARDANO_NETWORK=preprod` and set either `DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID` for Preprod. Demeter takes priority. Leave `MNEMONIC` blank. Stop any local Yaci devnet first because its endpoint takes precedence.

```sh
just frontend
```

- Open **[Feeds](http://127.0.0.1:5173/feeds)** to compare pool samples, confirmed prices and TWAP history. The [12 mainnet pools](off-chain/src/feed-catalog.ts) are read-only.
- Switch pools in **[Lending markets](http://127.0.0.1:5173/demo#markets)** to inspect liquidity, open loans and health factors.
- **[Preview a loan](http://127.0.0.1:5173/demo?pair=tusdm-ada#preview)** without a wallet. Change the collateral amount to see the borrowing limit and proceeds. To borrow, connect a Preprod wallet with test ADA and the selected collateral.
- Under **[Borrow](http://127.0.0.1:5173/demo#borrow) → Your loans → Manage loan**, repay part or all of the debt or adjust collateral. **Liquidations** lists loans at or above 75% loan-to-value when the feed is fresh.

### Read a feed from the terminal

After the build, these commands need no wallet. Without a provider key, read-only Preprod commands can use public Koios.

```sh
cd off-chain
CARDANO_NETWORK=preprod node dist/cli.js feed-read ../deployments/preprod.json
CARDANO_NETWORK=preprod node dist/cli.js feed-read ../deployments/preprod-tusdm.json
```

Use `twap` only when `status` is `live` and the reading meets your freshness limit. See [units and contract reads](spec/dwelt.md#reading-a-feed) for conversion and on-chain checks.

## Testing

Install [Yaci DevKit](https://devkit.yaci.xyz/getting-started/npm) for the local ledger tests. Run from the repository root.

```sh
npm install -g @bloxbean/yaci-devkit@0.12.0
CARDANO_INIT_REQUIRE_DEVNET=1 just test
```

The [oracle test](off-chain/src/oracle.integration.test.ts) moves the pool price by more than 50% in one sample and verifies that the TWAP holds. The [three-pool test](off-chain/src/composite.integration.test.ts) checks outlier exclusion, suspension, repayment and recovery. The [lending tests](off-chain/src/lending.integration.test.ts) exercise deposits, borrowing, repayment, liquidation and lender losses.

## Team and credits

**Team** DWELT · **Member** Ukpaa Chigozie

We built the oracle, price history, keepers and lending demo. We adapted the MeshJS and Yaci setup from [cardano-init](https://github.com/chigozzdevv/dwelt/tree/f30d37c74c05458fc14b065f65d0b0248246c134) and replaced the gift-card example.

[ContractsLibrary](https://github.com/input-output-hk/contracts-library) provides the Settings validator and transaction builders. Dwelt checks [DEX pool formats](spec/dwelt.md#sources) for Minswap V2, SundaeSwap V3 and WingRiders Rapid. The React client uses TradingView Lightweight Charts and Geist fonts.

Dwelt is unaudited. The lending demo runs on Cardano Preprod with test assets.
