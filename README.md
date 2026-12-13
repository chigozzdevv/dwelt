# Dwelt

**[Dwelt](https://dwelt.web.app) is a trust-minimized, on-chain price oracle for Cardano native assets.** Its smart contracts derive prices directly from verified liquidity pool reserves. DeFi protocols can use [these prices](https://dwelt.web.app/feeds) to value collateral, verify quotes and settle markets.

[![Quickstart](https://img.shields.io/badge/Quickstart-126B56)](https://dwelt.web.app/docs)
[![Preprod transactions](https://img.shields.io/badge/Preprod_transactions-343E4A)](#proof-of-execution)
[![Protocol spec](https://img.shields.io/badge/Protocol_spec-343E4A)](spec/dwelt.md)

- [Watch the video demo](https://www.youtube.com/watch?v=s0MtlvH5VeU)
- [Try the demo app](https://dwelt.web.app/demo)
- [Read the docs](https://dwelt.web.app/docs)
- [View the presentation](https://docs.google.com/presentation/d/1godJ0TZ8-WKy8CeoiCNPRx9tvWOPZFrNVAmJThJmX9A/edit?usp=drivesdk)

## How it works

1. **Observe.** Anyone can submit an observation. The smart contract independently verifies the pool reserves and calculates the price on-chain.
2. **Confirm.** A median filter dampens isolated spikes. After warm-up, the Preprod feeds limit price changes to 0.5% per minute.
3. **Read.** A smart contract checks the feed’s freshness and calculates the time-weighted average price (TWAP) in ADA within the same transaction.

The [lending demo](https://dwelt.web.app/demo) uses Dwelt’s 30-minute TWAP to set borrowing limits on Cardano Preprod. A stale feed blocks new loans while repayments stay open.

## Developer quickstart

Use the Dwelt SDK to read current prices, subscribe to updates and query price history for Cardano native assets. You can access the Preprod feeds without a wallet or API key.

### TypeScript

```sh
npm install dwelt-sdk
```

```ts
import { Dwelt } from "dwelt-sdk";

const dwelt = new Dwelt({ network: "preprod" });
const pair = "tUSDM/ADA";

const unsubscribe = dwelt.subscribe(pair, reading => {
  if (reading.status === "live") console.log(pair, reading.price);
  else console.log(pair, reading.status);
}, { onError: console.error });
```

The subscription sends the current reading first. Call `unsubscribe()` to stop. Use `dwelt.getPrice(pair)` for a single reading or `dwelt.getHistory(pair, 100)` for up to 100 confirmed observations.

The SDK defaults to [native feeds](https://dwelt.trydepth.xyz/v1/feeds). For [composite feeds](https://dwelt.trydepth.xyz/v2/feeds), set `version: "v2"` in the constructor. Each reading includes the liquidity and status of every source pool.

### Aiken

Pin the [feed identity](#preprod-contracts) in your validator and include the feed output as a reference input. The [Aiken reader](spec/dwelt.md#contract-integration) checks freshness and calculates the TWAP inside the transaction.

## Proof of execution

Lenders supplied **3,000 test ADA per pool** on Cardano Preprod. The transactions below trace each market from feed registration through borrowing and full repayment.

| Operation | tMIN/ADA | tUSDM/ADA |
| --- | --- | --- |
| Register feed | [0eb58bc3…aea215dc](https://preprod.cardanoscan.io/transaction/0eb58bc3fd8e1f816f07ef8e41404953458a230268abed16cd498451aea215dc) | [3eef5f15…8c2a94a8](https://preprod.cardanoscan.io/transaction/3eef5f15fbc5a2d4e5bb57415b1f06798f2e5e696746bc1cdbcde4ce8c2a94a8) |
| Publish observation | [c4e1402e…778ecbbc](https://preprod.cardanoscan.io/transaction/c4e1402e2c9304d940b58b5708168149a0a80cf197e01f2303d0d870778ecbbc) | [0bb76a15…57dc148b](https://preprod.cardanoscan.io/transaction/0bb76a15fe0b0fb24beeea8752c9b3c3cedaa539d7b86b07e97228f357dc148b) |
| Create lending pool | [55402185…d7f73296](https://preprod.cardanoscan.io/transaction/554021850e2bb00acb23f4a3ddcecb1f3a2a04216905aee32fee2a4ed7f73296) | [8828bbc7…bfc18cff](https://preprod.cardanoscan.io/transaction/8828bbc7e10faeac498ba500c3060fd5910c170ba31fe66c65f1660abfc18cff) |
| Borrow 1.2 ADA | [f5c04bc6…8fca7011](https://preprod.cardanoscan.io/transaction/f5c04bc68bb3c403ddf167b1465b6923ee183f30854b861287dfbbef8fca7011) | [0fa30885…4ff6e157](https://preprod.cardanoscan.io/transaction/0fa3088582925930389d8353fe09c9001bed16d6fc25c6cc74b2dad34ff6e157) |
| Repay in full | [7b6d60fb…b38c17d6](https://preprod.cardanoscan.io/transaction/7b6d60fb972b3e1cb4f2365fc265debde57706cd1c2345aeadef7647b38c17d6) | [e00059a2…f48d371d](https://preprod.cardanoscan.io/transaction/e00059a2c9c35d42f8c3776624a57a7bd81a655aae86dd42a0ecf384f48d371d) |

| Market | Supplied | Transaction hash |
| --- | ---: | --- |
| tMIN/ADA | 60 ADA | [c1369302…839f0781](https://preprod.cardanoscan.io/transaction/c136930266ce8eb02d2a37ca2fb976c39cf8242568e13a1066064cc3839f0781) |
| tMIN/ADA | 60 ADA | [9f79f8de…b804be38](https://preprod.cardanoscan.io/transaction/9f79f8de5cc73a0e4cc2d6c9eddaa3d8da8b4fd6f6f65f2e182ab796b804be38) |
| tMIN/ADA | 380 ADA | [5650a4d9…d2e8d9c2](https://preprod.cardanoscan.io/transaction/5650a4d9ca6fae11d0a61436270c4f1d2c8a01e749abe0609cb2ce38d2e8d9c2) |
| tMIN/ADA | 2,500 ADA | [e3b4fcbb…ae12cfc8](https://preprod.cardanoscan.io/transaction/e3b4fcbb0edcca94c55523b5677025d9da6fccf10efcf3ba7c978041ae12cfc8) |
| tUSDM/ADA | 120 ADA | [d3fc65e8…b5723cbf](https://preprod.cardanoscan.io/transaction/d3fc65e819f49f1803855ef4496632864ff4fa992fe459fd7ddcce28b5723cbf) |
| tUSDM/ADA | 380 ADA | [8faa6c0f…61b242e4](https://preprod.cardanoscan.io/transaction/8faa6c0f79a3bc6981bdea1db82f1ff2f4eea434f354df076938eb6561b242e4) |
| tUSDM/ADA | 2,500 ADA | [0e9a6f3f…23e6e782](https://preprod.cardanoscan.io/transaction/0e9a6f3fee51fef56b60c8b2596e1c8190d4ce04aad67f8fdadb1ad223e6e782) |

| Collateral | Borrowed | Transaction hash |
| --- | ---: | --- |
| 8,000,000,000 tMIN | 40 ADA | [832d6ed9…e84154c4](https://preprod.cardanoscan.io/transaction/832d6ed93c1d0fe8cab3bd80c8b58c6540720fdc23e3ce4d4633a803e84154c4) |
| 36 tUSDM | 25 ADA | [5f13e2e4…549e8d4c](https://preprod.cardanoscan.io/transaction/5f13e2e40eb1029f1fc49adcb5a199d6d4a79e062d4f76d4225568f4549e8d4c) |
| 24 tUSDM | 12 ADA | [91232427…2a8168af](https://preprod.cardanoscan.io/transaction/91232427b4624da391bc99db679f490d5f46c004541b386c5a47b28b2a8168af) |

The borrower placed swap orders for both tokens in [f46fe905…698bd453](https://preprod.cardanoscan.io/transaction/f46fe9056b7dfd46a81b3692735edd64077c7e4fe79a7b4c249ca0c1698bd453). The 40 ADA loan paid out 39.8 ADA after the 0.5% origination fee.

## Preprod contracts

### Native feeds and lending

Both lending markets use the [V1 feeds](https://dwelt.trydepth.xyz/v1/feeds). Pin the network, script address, policy ID and token name for each feed.

| Contract | Script address and policy ID |
| --- | --- |
| [tMIN/ADA](deployments/preprod.json) | [`addr_test1wqu544qpttd042jp9v304acqhkucmypd5k3a9el45pam7zckz0jhp`](https://preprod.cardanoscan.io/address/addr_test1wqu544qpttd042jp9v304acqhkucmypd5k3a9el45pam7zckz0jhp)<br>`394ad4015adafaaa412b22faf700bdb98d902da5a3d2e7f5a07bbf0b` |
| [tUSDM/ADA](deployments/preprod-tusdm.json) | [`addr_test1wplx5xscaue58rupm7lk4jaaqejggj5prl6ev7fg3emprysctzd5g`](https://preprod.cardanoscan.io/address/addr_test1wplx5xscaue58rupm7lk4jaaqejggj5prl6ev7fg3emprysctzd5g)<br>`7e6a1a18ef33438f81dfbf6acbbd0664844a811ff59679288e761192` |
| [tMIN lending](deployments/preprod-lending.json) | [`addr_test1wrzfq368rwsdpc65shxchhh7ejzlpr2yzps6yheftq4vt3cjvsnpd`](https://preprod.cardanoscan.io/address/addr_test1wrzfq368rwsdpc65shxchhh7ejzlpr2yzps6yheftq4vt3cjvsnpd)<br>`c49047471ba0d0e35485cd8bdefecc85f08d441061a25f29582ac5c7` |
| [tUSDM lending](deployments/preprod-tusdm-lending.json) | [`addr_test1wzpt4cfpef3yv7hl8adx79esf724t65p9el4punqhehwaac295w4f`](https://preprod.cardanoscan.io/address/addr_test1wzpt4cfpef3yv7hl8adx79esf724t65p9el4punqhehwaac295w4f)<br>`82bae121ca62467aff3f5a6f17304f9555ea812e7f50f260be6eeef7` |
| tMIN Settings | [`addr_test1wq9tj986ckqf508ej4jt239ng0m0m0kr34mfa2hptrhm24c44anv8`](https://preprod.cardanoscan.io/address/addr_test1wq9tj986ckqf508ej4jt239ng0m0m0kr34mfa2hptrhm24c44anv8)<br>`0ab914fac5809a3cf99564b544b343f6fdbec38d769eaae158efb557` |
| tUSDM Settings | [`addr_test1wrhgwrlhm27p3cntx9hl7wwwsw85u4ap0wukla2nwezv93sn3sdxq`](https://preprod.cardanoscan.io/address/addr_test1wrhgwrlhm27p3cntx9hl7wwwsw85u4ap0wukla2nwezv93sn3sdxq)<br>`ee870ff7dabc18e26b316fff39ce838f4e57a17bb96ff5537644c2c6` |

Each feed’s token name is the `feedName` in its manifest. Pool tokens use `504f4f4c` and Settings tokens use `73657474696e6773` (hex).

| Feed | Token name in hex |
| --- | --- |
| tMIN/ADA | `f9e524c1f215fd93408a393a6dab77096c1ee2cd4e5758b53e79640b` |
| tUSDM/ADA | `d1eb024fb55be98ec94c8042ee86e0a078c827bc033a9ab33a7c6280` |

### Composite feeds

[Composite feeds](spec/dwelt.md#composite-feeds) check liquidity, recent reserve changes and price agreement. Both USDCx pools must qualify. If the feed is suspended, the API returns `price: null` and each pool’s status.

| Pair | Sources | Registration | Current reading |
| --- | --- | --- | --- |
| [tMIN/ADA](deployments/preprod-tmin-v2.json) | Minswap V2 | [`f9115db8`](https://preprod.cardanoscan.io/transaction/f9115db8a73b91b28208e302d8f1331f7340eaae84e6f331e7508699862e97d1) | [API](https://dwelt.trydepth.xyz/v2/feeds/tMIN-ADA) |
| [tUSDM/ADA](deployments/preprod-tusdm-v2.json) | Minswap V2 | [`0a1489f1`](https://preprod.cardanoscan.io/transaction/0a1489f100acd9c5b8f6a169a1d59342ab3c00224b001e7b31393f14efb0a78e) | [API](https://dwelt.trydepth.xyz/v2/feeds/tUSDM-ADA) |
| [USDCx/ADA](deployments/preprod-usdcx-v2.json) | Minswap V2 and SundaeSwap V3 | [`aaa7cb59`](https://preprod.cardanoscan.io/transaction/aaa7cb5935b30e3b9168d55c0e0c1128359e0cb89a67745eebc34ff0c333741e) | [API](https://dwelt.trydepth.xyz/v2/feeds/USDCx-ADA) |

Use `new Dwelt({ network: "preprod", version: "v2" })` to read the [V2 feeds](https://dwelt.trydepth.xyz/v2/feeds).

### Signed price reports

[Signed reports](spec/dwelt.md#signed-reports) use off-chain sources. The [report catalogue](off-chain/scripts/preprod-feed.mjs) lists each token name, scale and maximum age.

| Contract | Script address and policy ID |
| --- | --- |
| ADA/USD | [`addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6`](https://preprod.cardanoscan.io/address/addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6)<br>`01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6` |
| BTC/USD | [`addr_test1wretlm20r9j82skjuj2ugknjea50d6psyc346psuddhxnhgzt75g9`](https://preprod.cardanoscan.io/address/addr_test1wretlm20r9j82skjuj2ugknjea50d6psyc346psuddhxnhgzt75g9)<br>`f2bfed4f19647542d2e495c45a72cf68f6e83026235d061c6b6e69dd` |
| ETH/USD | [`addr_test1wqqfx2x577wdjn30gduxnq50xqal66u7wpy308za6n60jusp3chvg`](https://preprod.cardanoscan.io/address/addr_test1wqqfx2x577wdjn30gduxnq50xqal66u7wpy308za6n60jusp3chvg)<br>`009328d4f79cd94e2f437869828f303bfd6b9e7049179c5dd4f4f972` |
| USDCx/USD | [`addr_test1wqkn0w53nut8m567m7u8y3d8rh8q8s55gsgmtrtth6qxlqc74v9jt`](https://preprod.cardanoscan.io/address/addr_test1wqkn0w53nut8m567m7u8y3d8rh8q8s55gsgmtrtth6qxlqc74v9jt)<br>`2d37ba919f167dd35edfb87245a71dce03c2944411b58d6bbe806f83` |
| NIGHT/ADA | [`addr_test1wzvrnj98caxpvms3qqtgrxmq68ueg0l9rsx7q84x3f8qz6s4gzc64`](https://preprod.cardanoscan.io/address/addr_test1wzvrnj98caxpvms3qqtgrxmq68ueg0l9rsx7q84x3f8qz6s4gzc64)<br>`9839c8a7c74c166e110016819b60d1f9943fe51c0de01ea68a4e016a` |

## Run locally

Install [just](https://just.systems), [Aiken 1.1.24](https://aiken-lang.org) and Node.js 22.12+ with npm. Run from the repository root.

```sh
just build
cp -n off-chain/.env.example .env
```

Set `DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID` in the root `.env` for Preprod. Demeter takes priority. Leave `MNEMONIC` blank for the demo. Stop any running Yaci devnet before switching to Preprod.

```sh
just frontend
```

- Compare pool samples, confirmed prices and TWAP history on [Feeds](http://127.0.0.1:5173/feeds). The [mainnet pools](off-chain/src/feed-catalog.ts) are read-only.
- Check liquidity, open loans and health factors in [Lending markets](http://127.0.0.1:5173/demo#markets).
- [Preview a loan](http://127.0.0.1:5173/demo?pair=tusdm-ada#preview) without a wallet. Change the collateral amount to see the borrowing limit and proceeds.
- [Borrow](http://127.0.0.1:5173/demo#borrow) with a Preprod wallet holding test ADA and the selected collateral. Under **Your loans**, choose **Manage loan** to repay or adjust collateral.

### Read a feed from the terminal

The CLI can read Preprod through public Koios without a provider key.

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

### Local ledger tests

| Suite | What it verifies |
| --- | --- |
| [Oracle](off-chain/src/oracle.integration.test.ts) | An isolated price spike of more than 50% leaves the TWAP unchanged. |
| [Three pools](off-chain/src/composite.integration.test.ts) | Outlier exclusion, suspension, repayment and recovery. |
| [Lending](off-chain/src/lending.integration.test.ts) | Supply, withdrawals, borrowing, collateral changes, repayment, liquidation and bad debt for both token precisions. |
| [Stale prices](off-chain/src/lending.integration.test.ts#L122-L130) | Borrowing, collateral withdrawals and liquidation stop. Repayment and collateral deposits still work. |

## Team and credits

**Team** DWELT · **Member** Ukpaa Chigozie

We built the oracle, price history, keepers, SDK and lending demo. We adapted the MeshJS and Yaci setup from [cardano-init](https://github.com/chigozzdevv/dwelt/tree/f30d37c74c05458fc14b065f65d0b0248246c134).

[ContractsLibrary](https://github.com/input-output-hk/contracts-library) provides the Settings validator and transaction builders. Dwelt checks [DEX pool formats](spec/dwelt.md#sources) for Minswap V2, SundaeSwap V3 and WingRiders Rapid. The React client uses TradingView Lightweight Charts and Geist fonts.

Dwelt is unaudited. The lending demo runs on Cardano Preprod with test assets.
