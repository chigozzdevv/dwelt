# Dwelt: build spec

> **Dwelt: Cardano prices that have proved they stayed.**
> Manipulation-resistant price feeds, computed on-chain from Cardano's own DEX pools, with no operators.

- **Hackathon:** Cardano DevX Hackathon ("Build DeFi on Cardano"), 10–13 Dec 2026. Sponsor IOG, run by alwaystrue.
- **Repo:** https://github.com/chigozzdevv/dwelt (first commit: `cardano-init -n dwelt --contracts-library -d yaci`)
- **Code deadline:** 13 Dec, 18:00 UTC. **Pitch:** 14–15 Dec.
- **Status of this doc:** build plan written on 10 Dec. Where a value is a design choice rather than a fact, it says so.

## Implementation scope

The pool oracle in this document defines Dwelt's core protocol. Pool reserves are authenticated and the observation transition is computed by the validator on the same Cardano network. Any funded participant may submit an observation.

The application at `/demo` has two lending markets on Cardano Preprod. Borrowers select [tMIN](deployments/preprod-lending.json) or [tUSDM](deployments/preprod-tusdm-lending.json) as collateral. Lenders supply test ADA to the selected market. Borrowing and liquidation use that market's confirmed TWAP. The [lending specification](spec/lending.md) defines the accounting.

`/feeds` exposes the [tMIN/ADA](deployments/preprod.json) and [tUSDM/ADA](deployments/preprod-tusdm.json) Preprod oracles. Each feed reads its own authenticated pool on the same ledger. The 12 mainnet pool views are read-only and have no native Dwelt deployment.

The signed exchange and cross-network feeds described in [the implementation specifications](spec/README.md) have a separate publisher trust model. Their publication counts and archives do not count as permissionless pool-oracle deployments or history.

The [native implementation rules](spec/README.md#native-oracle-implementation) document datum compatibility, full-interval freshness, non-overlapping observations, bounded checkpoint overshoot and history recovery. See the [feed shortlist and pool measurements](spec/feed-research.md) for candidate pairs and the [README](README.md) for deployed identities and run commands.

---

## 1. The problem, in one paragraph

A contract that lends ADA against MIN needs to know how much ADA one MIN is worth. A signed report asks the contract to trust a price source. Reading the latest DEX reserves lets the contract verify a local price, but a trader can temporarily move that price just before borrowing. The same problem arises when a contract values collateral, liquidates a loan or settles a prediction market.

**Dwelt** reads Cardano's DEX pools on-chain and keeps a price history inside a contract. A price only counts once it has *stayed* across several blocks, and it can only move so fast. Any contract can then read a time-averaged price (a TWAP) that's expensive to fake. It can also use that price as an **anchor** to check an operator's signed price (Pyth's or a protocol's own reporter) before trusting it.

### Evidence

| Claim | Source |
|---|---|
| Charli3 ceased operations in May 2026 and says there is no native oracle on Cardano | [charli3.io](https://charli3.io/) |
| Pyth Pro listed ADA/USD and NIGHT/USD. Its crypto catalogue contained no direct ADA-quoted pair on 12 Dec 2026. | [Pyth symbols](https://pyth.dourolabs.app/v1/symbols) · [Coverage and token identities](spec/feed-research.md#pyth-coverage) |
| Liqwid lists markets for MIN, LQ, IAG, SNEK, NIGHT, COPI, iUSD and more, priced by its own off-chain reporter | Liqwid API; [Liqwid oracle docs](https://liqwid-labs.gitbook.io/liqwid-docs/risk-analysis/oracles) |
| AlphaGrowth's PRIME review lists "a second independent price-feed provider" among Cardano's missing pieces | [DailyCoin, 17 Sep 2026](https://dailycoin.com/cardanos-200m-defi-push-puts-evm-liquidity-in-focus/) |
| Bodega (Cardano prediction market) was exploited through its oracle | Reported 14 Aug 2026 (~$3.6k) |
| Splash lost 2.43M ADA to one missing reserve check: hand-rolled DeFi checks go wrong | [CryptoBasic, 14 Sep 2026](https://thecryptobasic.com/2026/09/14/cardano-defi-hit-as-splash-dex-loses-over-2-4m-ada-and-1-98m-oada-in-exploit/) |
| IOG's ContractsLibrary catalog treats oracle consumption as a cross-cutting building block (#9) and calls stale values the #1 oracle hazard | contracts-library issue #9 |
| Reading pool spot prices is the classic DeFi hack (bZx 2020; Harvest Finance ~$34M, 2020). Compound's 2020 Open Price Feed accepted signed reporter prices only within a band around a Uniswap TWAP | Public post-mortems / Compound docs |
| TWAPs have a known weakness: a block producer with consecutive blocks can hold a fake price with no arbitrage in between | [Mackinga et al., ETH Zürich, eprint 2022/445](https://eprint.iacr.org/2022/445.pdf) |
| No Cardano TWAP oracle found on GitHub or the web | Searched 10 Dec 2026 |

### Why protocols can't just read the pool themselves

They can read it in ten lines. The *safe* version is what's hard:

1. **History.** A Minswap V2 pool output gives current reserves. Dwelt builds a time series by sampling those reserves over many blocks.
2. **The defences.** One-block attacks, speed limits, freshness and cost-to-fake all have to be solved, tested and audited.
3. **Shared is stronger.** Every protocol that uses a feed also keeps it updated, so the history gets denser.

Minswap can't add history to its pools: V2 is deployed and can't be changed, and per-trade accumulators would cost every trader. Dwelt works with existing pools, without anyone's permission.

---

## 2. What Dwelt is, plainly

| Piece | What it is | Who uses it |
|---|---|---|
| **Feed** | One UTxO per token pair (e.g. MIN/ADA) holding the price history. It's identified by a Dwelt feed NFT. | Everyone reads it |
| **Observe** | A transaction anyone can send every couple of minutes. It reads the pool and updates the feed. | Keepers: any bot, the consuming protocol, us |
| **Read library** | Aiken functions a consuming contract calls to get the TWAP, freshness and cost-to-fake | Lending, CDPs, prediction markets |
| **Anchor check** | One function that rejects a signed price (Pyth or an operator) when it's too far from Dwelt's TWAP | Protocols already using an operator feed |
| **Settings** | ContractsLibrary's Settings protocol holds all of Dwelt's parameters. Changes are proposed, then applied after a delay. | Governance / us |
| **Pooled lending** | ADA deposits, collateralized loans and liquidation using the native TWAP | Lenders, borrowers, liquidators |
| **Dashboard** | Frontend: feeds, TWAP vs pool spot price, cost-to-fake, attack simulator, loan demo | Judges, users |

---

## 3. How it works

```mermaid
sequenceDiagram
    participant K as Keeper (anyone)
    participant P as DEX pool UTxO (Minswap V2)
    participant F as Dwelt feed UTxO
    participant S as Settings UTxO (ContractsLibrary)
    participant C as Consumer contract (e.g. loan)

    K->>F: Observe tx (spends feed)
    Note over K,F: reads P and S as reference inputs
    F->>F: accumulate old price × elapsed time
    F->>F: new price = median(old price, previous sample, new sample)<br/>moving at most 0.5%/min
    F->>F: store new sample as pending, maybe push checkpoint
    C->>F: Read (reference input, nothing spent)
    F-->>C: TWAP over window, freshness, depth / cost-to-fake
```

### The life of one observation (defaults in brackets are design choices, all held in Settings)

1. **Time.** The Observe transaction's validity range gives the time: `t = lower bound`. The range must be finite and at most `max_width` wide [2 min], so `t` is accurate to within 2 minutes.
2. **Rate limit.** `t ≥ last_obs + min_gap` [2 min]. Only one observation per feed every 2 minutes, which also caps contention.
3. **Pool.** The transaction must reference the real pool:
   - payment credential = the DEX's pool script hash;
   - it holds the DEX's pool validity NFT;
   - its datum pair = the feed's pair;
   - its quote-side reserve ≥ `min_depth` [50,000 ADA].
4. **Spot.** `p = reserve_quote × SCALE / reserve_base` (SCALE = 10¹²).
5. **Accumulate.** `cumulative += price × (t − last_obs)`, using the *previously confirmed* price for the time that just passed.
6. **Confirm (median of three).**
   - `target = median(old price, pending.price, p)`: the middle of the old confirmed price and the last two samples. The rate limit guarantees those samples are at least `min_gap` apart.
   - `price = clamp(target, around old price, ± max_move × minutes since last confirm)` [0.5%/min].

   A spike in one sample is always outvoted. A real move shows up in two samples in a row and gets through, one sample behind. During a crash the price can follow at the configured limit. At very small fixed-point prices, a floor-rounded movement allowance can be zero.
7. **Pending.** The new sample `(p, t)` becomes pending.
8. **Checkpoint.** If `t − newest checkpoint ≥ checkpoint_every` [5 min], push `(t, cumulative)`. Keep at most `max_checkpoints` [36, which is 3 hours].
9. **Output.** The feed continues at the same address with the same NFT, at least as much ADA, no other tokens, and exactly the datum the validator computed.

### Why this resists manipulation

- **One-sample spike:** the median ignores a single outlier, so a push that lands in one sample never counts. To move the price, it must show up in two samples in a row, at least 2 minutes (~6 blocks) apart.
- **Sustained push:** even when the attacker holds the price, the confirmed price moves at most 0.5%/min, so the TWAP moves even slower. Every block they hold it, arbitrage takes money from them.
- **Consecutive-block producer (ETH Zürich attack):** holding a price for about 6 blocks with no arbitrage means producing all of them. A 5% stake pool would manage that with probability around 0.05⁶ ≈ 1.6×10⁻⁸ per attempt. The speed limit still caps the damage.
- **Thin pools:** pools under `min_depth` are refused. Every reading also reports `depth`, so consumers can demand more.
- **Stale data:** readers reject a feed whose last observation is older than their `max_staleness`.
- **Fake pool:** the pool is authenticated by script hash, NFT and pair, never by address alone.
- **Parameter attacks:** Settings changes are proposed, then applied only after `apply_delay`, so consumers see them coming.
- **Who picks the sample times (the honest weak spot):** observations are permissionless and rate-limited. An attacker who wins every observation slot chooses when samples are taken, so they only need the pool pushed at those moments, not held the whole time. What still holds:
  - the speed limit caps how fast the confirmed price can move, whatever the samples say;
  - on batcher-executed pools (Minswap V2) the attacker can't push and undo inside their own transactions, so every pushed sample costs them arbitrage;
  - honest keepers, including consumers' own bots, compete for every slot.

  A median across several pools is the next defence (stretch).
- **Fail-safe:** if nobody observes, the feed goes stale and readers stop. It never serves an old price as fresh.

### Cost to fake (the maths)

For a constant-product pool with quote reserve `A` (e.g. ADA), pushing the price up by a factor `k` means swapping in `A(√k − 1)`. When arbitrage pushes it back, the attacker loses

```
loss(k) = A · (√k − 1)² / √k        (+ the pool fee on the swap)
        ≈ A · d² / 4                  for a small move d = k − 1
```

Derivation: reserves go `A → A√k`, `B → B/√k`. The attacker pays `A(√k−1)` and gets `B(1−1/√k)` tokens, worth `A(1−1/√k)` at the true price. The difference is `A(√k − 2 + 1/√k) = A(√k−1)²/√k`.

| Quote-side depth `A` | push 5% | push 10% | push 20% |
|---|---|---|---|
| 100,000 ADA | ~60 ADA | ~227 ADA | ~832 ADA |
| 500,000 ADA | ~298 ADA | ~1,136 ADA | ~4,158 ADA |
| 2,000,000 ADA | ~1,190 ADA | ~4,543 ADA | ~16,632 ADA |

These are **per arbitrage round**, excluding fees. **One push is cheap**, which is exactly why reading the spot price is unsafe and why Dwelt's protection comes from **time**: confirmation, the speed limit and the averaging window.

Example: to drag a confirmed price 10% on a 500k-ADA pool, the speed limit forces at least ~20 minutes of manipulated samples, and a 30-minute TWAP moves only part of that 10%.
- **Attacker wins every sample slot:** they need the pool pushed only at each sample, so ~10 samples (one per 2 min) at ~1,136 ADA each, **~11,000 ADA**.
- **Honest keepers sample at unpredictable times:** the attacker must hold the push continuously, closer to ~60 rounds (one per ~20 s block), **~68,000 ADA**.

Both figures assume arbitrage reverts each push. The dashboard shows the live numbers.

**Caveat:** on a pool where the attacker can swap directly and undo it in their own next transaction (like the demo's `test_pool`), each pushed sample costs only swap fees, and the speed limit is the only real bound. Batcher-executed pools such as Minswap V2 don't allow that, which is why production feeds target them.

On-chain, Dwelt stores `depth` at each observation. The read library offers a **conservative** cost so a consumer can require "faking a `d` move must cost more than my position":

```
cost_to_move(depth, d) = depth · d² · (1 − d) / 4
```

- **Never overstates:** it never exceeds the exact formula, for moves up or down.
- **Accuracy:** for upward moves, about 1% under at d = 10% and 4% under at d = 20%. For downward moves of those percentages, the bounds are about 19% and 36% below the exact model. The bound remains conservative in both directions.
- **Why not the plain `A·d²/4`:** it overstates by ~10% at 10% and ~20% at 20%. That's the unsafe direction, because it makes attacks look pricier than they are.

---

## 4. Architecture

```
                ┌──────────────────────────── on-chain (Aiken, Plutus V3) ───────────────────────────┐
                │                                                                                      │
 Minswap V2 ───►│  feed.ak        mint: Register (one-shot feed NFT)   spend: Observe                   │
 pool UTxO      │  lib/dwelt/*    types · math · pool (Minswap datum) · read (consumer API) · settings │
 (ref input)    │  lending.ak     pooled ADA market with native-TWAP collateral valuation             │
                │  test_pool.ak   test fixture: constant-product pool with Minswap's datum shape        │
 Settings ─────►│  (ContractsLibrary Settings, precompiled in @contracts-library/meshjs)               │
 UTxO (ref)     └──────────────────────────────────────────────────────────────────────────────────────┘
                ┌──────────────── off-chain (TypeScript, MeshJS 2) ────────────────┐
                │  feed.ts · pool.ts · read.ts · lending.ts · keeper.ts    │
                │  settings.ts (template, extended to DweltParams) · cli.ts         │
                └───────────────────────────────────────────────────────────────────┘
                ┌──────────── frontend (Vite + React + MeshJS) ────────────┐
                │  Feeds · Feed detail · Attack simulator · Loan demo       │
                │  provider: Blockfrost or Koios key from .env              │
                └───────────────────────────────────────────────────────────┘
```

### Target repo layout

```
dwelt/
├── Justfile                     # + frontend, deploy, keeper recipes
├── README.md                    # team, overview, preprod addresses & policy IDs
├── .env                         # CARDANO_NETWORK=preprod (template ships "preview": change it)
├── blueprint/plutus.json
├── on-chain/
│   ├── aiken.toml               # Aiken v1.1.24, stdlib v4.0.0, contracts-library-aiken (template pin)
│   ├── lib/
│   │   ├── protocol_settings.ak # rewritten: DweltSettings { params: DweltParams }
│   │   └── dwelt/
│   │       ├── types.ak         # FeedDatum, Sample, Checkpoint, PoolSource, redeemers
│   │       ├── math.ak          # spot, clamp, within_bps, accumulate, twap, cost_to_move
│   │       ├── pool.ak          # find + authenticate + decode a Minswap-shaped pool
│   │       ├── observe.ak       # next_datum(old, p, depth, t, params): the pure state machine
│   │       ├── read.ak          # consumer API: read(), anchor_ok()
│   │       └── testkit.ak       # mock tx/inputs (extends template helpers.ak)
│   └── validators/
│       ├── feed.ak
│       ├── lending.ak
│       └── test_pool.ak
├── off-chain/src/               # feed.ts pool.ts read.ts lending.ts keeper.ts settings.ts cli.ts
├── devnet/                      # integration.test.mjs → Dwelt scenarios
├── frontend/                    # new: Vite React app, .env.example
├── deployments/preprod.json     # generated by deploy, committed
└── spec/dwelt.md                # short protocol spec (cardano-init's spec/ folder)
```

The template's gift card goes. Keep its **Settings wiring pattern** (reference-input read, `settings_typed` shape, the `settings-init` flow) and replace the gift card with the feed.

---

## 5. On-chain design

### 5.1 Types (sketch, Aiken)

```aiken
// lib/dwelt/types.ak
use cardano/assets.{AssetName, PolicyId}

pub type Asset { policy_id: PolicyId, asset_name: AssetName }   // ADA = ("", "")

/// Which DEX a deployment reads. Baked into the feed validator's parameters.
pub type PoolSource {
  pool_script_hash: ByteArray,     // payment credential of pool UTxOs
  pool_auth_policy: PolicyId,      // policy of the pool validity NFT
  pool_auth_name: AssetName,       // Minswap V2: #"4d5350" ("MSP")
}

pub type Sample { price: Int, time: Int }            // price scaled by 1e12, time POSIX ms
pub type Checkpoint { time: Int, cumulative: Int }

pub type FeedDatum {
  base: Asset,                 // token being priced (e.g. MIN)
  quote: Asset,                // unit (usually ADA)
  price: Int,                  // last confirmed price, quote per base × 1e12
  last_obs: Int,               // time of last observation
  last_confirm: Int,           // time price was last confirmed
  confirmations: Int,          // count, for warm-up
  cumulative: Int,             // Σ price × Δt since registration
  pending: Option<Sample>,     // latest unconfirmed sample
  depth: Int,                  // quote-side reserve at last observation
  checkpoints: List<Checkpoint>, // newest first, length ≤ max_checkpoints
}

pub type FeedMintRedeemer { Register { seed: OutputReference, pool_ix: Int, out_ix: Int } }
pub type FeedSpendRedeemer { Observe { pool_ix: Int, out_ix: Int } }
```

### 5.2 Parameters in ContractsLibrary Settings

The template deploys the library's **`settings_typed`** validator, which only accepts a value shaped `Constr(0, [_])`. So all of Dwelt's parameters are wrapped in one field, exactly as the template's comment in `protocol_settings.ak` suggests.

```aiken
pub type DweltParams {
  paused: Bool,
  min_gap_ms: Int,              // 120_000   (also the confirmation delay)
  max_width_ms: Int,            // 120_000
  max_move_bps_per_min: Int,    // 50        (0.5%/min)
  min_depth: Int,               // 50_000_000_000 lovelace
  checkpoint_every_ms: Int,     // 300_000
  max_checkpoints: Int,         // 36
  warmup: Int,                  // 5 confirmations before readable / clamped
}
pub type DweltSettings { params: DweltParams }   // single field → Constr(0, [params])
```

- **Read path:** `contracts_library/settings/utils.get_settings_datum(tx, settings_policy, settings_token_name)`, then `expect s: DweltSettings = datum.current`. Same as the template.
- **Settings policy and token name:** these are **validator parameters**, never taken from a datum or redeemer.
- **Changing parameters:** propose, then apply after `apply_delay` (spec §3.b of the library). Use 0 on devnet and e.g. 1 hour on preprod. Consumers can watch `next` / `next_apply` and react before a change lands.
- **Devnet values:** devnet runs scaled-down timings (e.g. `min_gap_ms = 10_000`) so `just test` stays fast. Same code, different Settings value.
- **Off-chain:** `off-chain/src/settings.ts` currently encodes `{ pause_protocol }`. Change it to encode `DweltParams`, and `pause` / `unpause` to flip `params.paused`.

### 5.3 `feed.ak`: one validator, two handlers

Parameters: `settings_policy`, `settings_token_name`, `source: PoolSource`. The feed NFT's policy is this script's own hash, so the NFT and the address belong together.

**`mint` → `Register { seed, pool_ix, out_ix }`**
1. Settings read, `!paused`.
2. `seed` is spent in this tx (one-shot).
3. Exactly one token minted under own policy: name = `blake2b_224(cbor(seed))`, quantity 1.
4. `pool_ix` points at an authentic pool (§5.4) for `(quote, base)`, with depth ≥ `min_depth`.
5. `out_ix` output: at own script address (payment credential = own hash), holds exactly the new NFT plus ADA, and has an inline datum equal to the initial datum: `price = p`, `pending = Some(p, t)`, `confirmations = 0`, `cumulative = 0`, `checkpoints = [(t, 0)]`, `last_obs = last_confirm = t`, `depth`.
6. Validity range finite and ≤ `max_width`.

Burning is refused in the MVP (feeds are permanent). A retire path gated by Settings' applier is a stretch goal.

**`spend` → `Observe { pool_ix, out_ix }`**
1. Settings read, `!paused`.
2. The own input holds exactly one feed NFT (own policy). **Exactly one input in the tx sits at the feed script address.** This stops double satisfaction: one output can't satisfy two feeds.
3. Validity range finite, `upper − lower ≤ max_width`, `t = lower`, `t ≥ last_obs + min_gap`.
4. Authentic pool at `reference_inputs[pool_ix]` for the datum's pair, with depth ≥ `min_depth`.
5. `expected = observe.next_datum(old, p, depth, t, params)` (pure function, §5.5).
6. `outputs[out_ix]` at own address, with: same NFT; lovelace ≥ input lovelace; **no other policy**; inline datum `== expected`; no reference script.

Everything else is free: any keeper can send it and pay the fee.

### 5.4 `pool.ak`: authenticating a Minswap-shaped pool

Minswap V2's `PoolDatum` (from `minswap-dex-v2/lib/amm_dex_v2/types.ak`):

```aiken
pub type PoolDatum {
  pool_batching_stake_credential: StakeCredential,
  asset_a: Asset, asset_b: Asset,
  total_liquidity: Int,
  reserve_a: Int, reserve_b: Int,
  base_fee_a_numerator: Int, base_fee_b_numerator: Int,
  fee_sharing_numerator_opt: Option<Int>,
  allow_dynamic_fee: Bool,
}
```

Checks on the reference input:
- `address.payment_credential == Script(source.pool_script_hash)`
- `quantity_of(value, source.pool_auth_policy, source.pool_auth_name) == 1`
- inline datum decodes as `PoolDatum`, and `{asset_a, asset_b} == {quote, base}`. Minswap sorts pairs, so ADA is always `asset_a`. Handle both orders generally.
- `reserve_a > 0 && reserve_b > 0`

Then `p = reserve_quote * 1e12 / reserve_base` (floor) and `depth = reserve_quote`.

**Minswap V2 constants** (from the official `@minswap/sdk` 0.5.0 `DexV2Constant` and the repo README):

| | Preprod | Mainnet |
|---|---|---|
| Pool script hash | `d6ba9b7509eac866288ff5072d2a18205ac56f744bc82dcd808cb8fe` | `ea07b733d932129c378af627436e7cbc2ef0bf96e0036bb51b3bde6b` |
| Pool validity NFT | `d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b` . `4d5350` | `f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c` . `4d5350` |
| LP policy | `d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b` | `f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c` |
| Pool creation address | `addr_test1zrtt4xm4p84vse3g3l6swtf2rqs943t0w39ustwdszxt3l5rajt8r8wqtygrfduwgukk73m5gcnplmztc5tl5ngy0upqhns793` | (see Minswap README) |

To list preprod pools, query UTxOs holding asset `d6aae…1d0b4d5350` (Blockfrost `/assets/{asset}/addresses`, then the UTxOs at the pool address).

### 5.5 `observe.ak`: the state machine (pure, the heart of the tests)

```aiken
pub fn next_datum(d: FeedDatum, p: Int, depth: Int, t: Int, k: DweltParams) -> FeedDatum {
  let cumulative = d.cumulative + d.price * (t - d.last_obs)

  // pending.time == last_obs, and Observe enforces t >= last_obs + min_gap,
  // so the two samples are always at least min_gap apart.
  let (price, last_confirm, confirmations) =
    when d.pending is {
      Some(s) -> {
        let target = median3(d.price, s.price, p)  // one outlier never wins
        let new_price =
          if d.confirmations < k.warmup {
            target                              // warm-up: no clamp yet
          } else {
            clamp_move(d.price, target, k.max_move_bps_per_min, t - d.last_confirm)
          }
        (new_price, t, d.confirmations + 1)
      }
      None -> (d.price, d.last_confirm, d.confirmations)
    }

  let checkpoints =
    push_checkpoint(d.checkpoints, Checkpoint { time: t, cumulative },
                    k.checkpoint_every_ms, k.max_checkpoints)

  FeedDatum { ..d, price, last_obs: t, last_confirm, confirmations, cumulative,
              pending: Some(Sample { price: p, time: t }), depth, checkpoints }
}
```

`math.ak`:
- `median3(a, b, c)`: the middle of three values.
- `within_bps(a, b, bps) = 10_000 * abs(a - b) <= bps * b` (used by the anchor check)
- `clamp_move(old, target, bps_per_min, dt_ms)`: `max_delta = old * bps_per_min * dt_ms / (10_000 * 60_000)`, then clamp `target` into `[old − max_delta, old + max_delta]`.
- `push_checkpoint`: push only if `t − head.time ≥ every`, then `list.take(max)`.
- `twap(cum_new, t_new, cum_old, t_old) = (cum_new − cum_old) / (t_new − t_old)`
- `cost_to_move(depth, d_bps) = depth * d_bps * d_bps * (10_000 - d_bps) / 4_000_000_000_000` (conservative lower bound, §3)

**Rounding:** floor everywhere. The clamp's `max_delta` rounds down, which is the conservative direction.

### 5.6 `reader.ak`: what consumers call

```aiken
pub type FeedReading {
  twap: Int,
  confirmed: Int,
  depth: Int,
  as_of: Int,
  confirmations: Int,
  effective_window_ms: Int,
  base: Asset,
  quote: Asset,
}

pub fn read(tx: Transaction, feed_policy: PolicyId, feed_name: AssetName,
            window_ms: Int, max_staleness_ms: Int, warmup: Int) -> FeedReading

pub fn anchor_ok(reported: Int, reading: FeedReading, max_dev_bps: Int) -> Bool
```

1. Find exactly one reference input that holds only ADA and one copy of the configured feed NFT at the enterprise script address derived from its policy.
2. Read the inline `FeedDatum`. Require positive confirmed price and quote depth and at least the requested number of confirmations.
3. Require finite bounds, a lower bound at or after the last observation, and an upper bound within the configured freshness limit.
4. Extrapolate the accumulator to the lower bound and pick the newest checkpoint at least `window_ms` old. Reject missing checkpoints and effective windows over twice the request.
5. Compute the positive TWAP over the effective window and return the feed's asset identities.

Lending pins the feed's exact NFT and verifies the returned base and quote against its configured collateral and ADA. A consumer can compare a separately authenticated signed price with `anchor_ok`.

### 5.7 `lending.ak`: the pooled lending consumer

The [lending specification](spec/lending.md) defines the authenticated ADA pool, share receipts, collateral loans, origination fee, withdrawals, repayment and liquidation. Every price-dependent action uses the same-chain Dwelt TWAP through the transaction's full validity interval. Markets can optionally authenticate a reporter quote during liquidation and require agreement with Dwelt's anchor. A loan remains repayable and accepts collateral additions if the feed is unavailable.

If losses bring the pool's cash and debt to zero, anyone can close a worthless receipt in full and return its entire rent to the original lender. Deposits can resume once all outstanding shares have been cleared.

### 5.8 `test_pool.ak`: a test fixture, not a product

A minimal constant-product pool that uses **Minswap V2's exact `PoolDatum` shape**, plus a one-shot policy that mints its own `"MSP"` validity NFT. Only `Swap { a_to_b, amount_in, min_out }` (0.3% fee, k must not fall) and `Deposit` (creator only).

Why: Yaci devnet has no Minswap, and swaps on Minswap's preprod pools go through its batchers, which a demo can't control. Dwelt's feed is parameterised by `PoolSource`, so:
- **Devnet and controlled oracle tests:** feed deployment with `source = test_pool`.
- **Preprod real-pool proof:** a second feed deployment with `source = Minswap V2 preprod` (read-only observations of a live Minswap pool).

Label it clearly in the README as a fixture so nobody mistakes it for a product.

---

## 6. Security checklist (what alwaystrue will look for)

| Risk | Mitigation in Dwelt | Test |
|---|---|---|
| Double satisfaction | Observe requires exactly one input at the feed address; outputs selected by explicit `out_ix` and checked fully | two feeds, one output → fail |
| Value smuggling / dust tokens | Continuing output: same NFT, ≥ lovelace, **no other policy** | extra token → fail; less ADA → fail |
| Datum tampering | Output datum must **equal** the recomputed datum | mutate each field → fail |
| Fake pool | Script hash + validity NFT + pair, all three | wrong script / no NFT / wrong pair → fail |
| Thin pool | `min_depth` | below → fail |
| Clock games | Finite bounds; width ≤ `max_width`; `t = lower` | open / wide range → fail |
| Spam / contention | `min_gap` | too-soon observe → fail |
| One-sample manipulation | Median of old price and two samples ≥ `min_gap` apart | single spike sample never moves the price |
| Sustained manipulation | `max_move` clamp after warm-up | property: `|Δprice| ≤ bound(dt)` |
| Stale reads | Consumer `max_staleness` | stale feed → read fails |
| Short history | Read fails without a checkpoint ≥ window old | young feed → fail |
| Bad registration price | Warm-up: unreadable until `warmup` confirmations | read during warm-up → fail |
| Parameter abuse | Settings propose → delayed apply; settings identity in validator params | read with fake settings NFT → fail |
| Unbounded loops / datum growth | Checkpoints capped at `max_checkpoints`; fixed-size datum | property: length ≤ max |
| Division by zero | Reserves > 0 required | zero reserve → fail |
| Invalid signed lending quote | Ed25519 signature + timestamp + anchor | bad sig / stale / off-anchor → fail |
| NFT duplication | One-shot seed; name = hash(seed) | reuse seed / mint 2 → fail |
| Paused protocol | `params.paused` blocks Register and Observe | paused → fail |

**Known limits (say them, don't hide them):**
- Thin pools can still be pushed by someone willing to pay for it. Dwelt prices the attack instead of claiming immunity.
- A real crash is delayed by the speed limit. Consumers must size liquidation margins to the window they choose.
- Griefing can freeze a feed, which then goes stale. That fails safe.
- ContractsLibrary is beta and unaudited.

---

## 7. Off-chain (TypeScript, MeshJS 2.0.1, template pins)

Keep the template's structure (`contract.ts`-style pure builders, `node.ts` for Node-only bits, a shared provider object so MeshWallet's UTxO cache clears after submit).

| Module | Does |
|---|---|
| `pool.ts` | Find pool UTxOs by validity NFT; decode `PoolDatum`; spot price; `listMinswapPools(provider)` |
| `feed.ts` | `registerFeed(seed, pool)`, `observe(feed, pool)`: builds txs with validity range `[chainTime, chainTime + 90 s]`. Mirrors `next_datum` in TS to produce the exact output datum |
| `read.ts` | Decode `FeedDatum`; off-chain TWAP / cost-to-move for the UI (same formulas as `math.ak`) |
| `keeper.ts` | Loop: for each feed, observe when `now ≥ last_obs + min_gap`; retry on contention ("input already spent"); log |
| `lending.ts` | Build supply, withdrawal, borrowing, repayment, collateral and liquidation transactions for the pooled market |
| `settings.ts` | Template's file, re-typed to `DweltParams` |
| `cli.ts` | Commands below |

**CLI / Justfile recipes** (`just -f off-chain/Justfile <cmd>`):

```
settings-init [delay]      # launch Settings with DweltParams (template flow)
pause | unpause            # flip params.paused (propose + apply)
pool-create <token> <ada>  # test_pool: mint test token + create pool
swap <pool> <dir> <amt>    # test_pool swap
feed-register <pool>       # register a feed on a pool (test_pool or Minswap)
observe <feed>             # one observation
keeper <feed...>           # run the keeper loop
read <feed> <window>       # print TWAP, depth, cost-to-move
lending-init <feed>        # initialize a lending market against a native feed manifest
lending-status             # read the deployed market
lending-supply <lovelace>  # supply ADA and create a share receipt
lending-borrow <lovelace> <collateral-atoms>
lending-liquidate <id>      # liquidate an eligible loan at the native TWAP
```

**Providers:** the template uses a local devnet when `INDEXER_URL` is set in `.env`, else Demeter (`DEMETER_API_KEY`). For preprod scripts, also accept `BLOCKFROST_PROJECT_ID` or `KOIOS_API_KEY`. Blockfrost shuts down preprod on 30 Dec, after judging, but keep Koios working too.

---

## 8. Frontend

- **Stack:** Vite + React + TypeScript + MeshJS (browser wallet via CIP-30, optional: the dashboard works read-only without a wallet).
- **Run:** root Justfile recipe `frontend: cd frontend && npm install && npm run dev`, documented in the README.
- **`frontend/.env.example`:**
  ```
  VITE_NETWORK=preprod
  VITE_PROVIDER=blockfrost        # or koios
  VITE_BLOCKFROST_PROJECT_ID=
  VITE_KOIOS_API_KEY=
  ```
- **Deployment data:** reads `deployments/preprod.json` (script hashes, feed NFTs, Settings NFT, pool refs).

**Pages:**
1. **Feeds:** each feed with pair, confirmed price, 30-min TWAP, pool spot price now, depth, cost to move 5%/10%, last observation age, and a status (warming up / live / stale / paused).
2. **Feed detail:** chart of pool spot vs confirmed vs TWAP over 3 hours (from checkpoints plus off-chain history), plus the pending sample and recent observations.
3. **Lending demo:** show pool cash and debt, share balances, loan collateral, LTV and oracle status. The connected wallet signs lending transactions, and confirmed results link to the explorer.

Use the frontend-design skill for the visual design. The story on screen should read in five seconds: **red line jumps, Dwelt line doesn't.**

---

## 9. Testing plan (`just test` must pass, devnet included)

### Aiken (`aiken check`): unit plus property tests
- **math:**
  - spot from reserves;
  - `within_bps` edges;
  - clamp property: `|new − old| ≤ old·bps·dt/(10⁴·6·10⁴)`;
  - accumulator monotone for positive prices;
  - TWAP of a constant price equals that price (property);
  - `cost_to_move` **never exceeds** the exact `A(√k−1)²/√k` for up and down moves (property), with upward 10%/20% and downward 10%/20% regression cases. The original 4% accuracy target in both directions does not follow from this formula.
- **observe (state machine):**
  - one outlier sample (high or low) leaves the price unchanged;
  - two samples in a row at a new level move the price there (subject to the clamp);
  - a steady crash moves down when the floor-rounded movement allowance is positive (property);
  - no pending sample (fresh feed) → price unchanged;
  - warm-up skips clamp;
  - checkpoint cadence and cap;
  - pending always replaced.
- **feed.ak `Observe`:** happy path, plus every row of the §6 table as a `fail` test.
- **feed.ak `Register`:** one-shot, name = hash(seed), single mint, initial datum exact, pool checks.
- **read:** stale, warm-up, short history, wrong NFT, wrong address, correct TWAP over a scripted history.
- **lending:** verify shared pool accounting, owner authorization, LTV boundaries, full-interval feed freshness, collateral payouts, and rejection of invalid anchored reports.
- **test_pool:** k never decreases, fee applied, NFT stays.

### Off-chain (`vitest`)
- `FeedDatum` / `DweltParams` encode→decode round-trip against the blueprint.
- TS `nextDatum` equals Aiken `next_datum` on shared fixtures (export fixtures from Aiken tests as JSON).
- TWAP / cost maths parity with `math.ak`.

### Devnet end-to-end (Yaci, `devnet/integration.test.mjs`)
Run with devnet-scaled Settings (`min_gap_ms = 10 s`, `checkpoint_every_ms = 20 s`):
1. `settings-init` → create `test_pool` ADA/tDWLT → register feed → observe until warm.
2. Verify that transient reserve deviations respect the oracle movement bound.
3. Supply ADA from distinct lenders and borrow against authenticated collateral at an eligible TWAP.
4. Verify repayment, collateral payout, liquidity withdrawal and liquidation accounting against the validator rules.
5. **Pause:** `pause`, then Observe fails. `unpause`, then it works.

Set `CARDANO_INIT_REQUIRE_DEVNET=1` locally before submitting so a skipped devnet run can't pass silently.

---

## 10. Preprod deployment

1. Wallet: throwaway mnemonic in `off-chain/.env.local` (gitignored), funded from the preprod faucet.
2. Switch the network in `.env`: `CARDANO_NETWORK=preprod`.
3. `settings-init` with production `DweltParams` and an `apply_delay` (e.g. 1 h; shorter is fine for the demo, but say so).
4. Publish **reference scripts** for `feed`, `lending` and `test_pool` (cheaper txs).
5. Create a `test_pool` ADA/tDWLT pool and register its feed.
6. Find a live **Minswap V2 preprod pool** (validity NFT `d6aae…1d0b.4d5350`) with real reserves, deploy the Minswap-source feed, and register it.
7. Run `keeper` for **at least 3 hours before the demo** so checkpoints cover the window.
8. Bootstrap the lending market and make its native feed identity available to the demo.
9. Write everything to `deployments/preprod.json` and the README table:

| Script | Address | Policy ID / hash |
|---|---|---|
| Settings (ContractsLibrary `settings_typed`) | … | … |
| Feed (test_pool source) | … | … |
| Feed (Minswap V2 source) | … | … |
| Pooled lending | … | … |
| test_pool + its auth policy | … | … |

---

## 11. Build plan (UTC)

| When | Goal | Done when |
|---|---|---|
| **Thu 10 Dec, evening** | Install Aiken v1.1.24 (`npm i -g @aiken-lang/aikup && aikup install v1.1.24`) and Yaci DevKit 0.12 (`npm i -g @bloxbean/yaci-devkit@0.12`). Get `just build && just test` green on the untouched template. Switch `.env` to preprod. Write `types.ak` + `math.ak` + tests | Template green; math tests pass |
| **Fri 11 Dec** | `observe.ak` + `pool.ak` + `feed.ak` (Register, Observe) with all §6 fail tests. `test_pool.ak`. Off-chain `pool.ts`, `feed.ts`, settings re-typed. Devnet happy path | Register → observe ×N works on devnet |
| **Sat 12 Dec** | `read.ak` + `lending.ak`. Oracle and lending scenarios on devnet. `keeper.ts`. **Deploy to preprod** and start the keeper early. Record real fees and execution units of the first observations for the pitch's unit economics (§12) | Devnet scenarios 1–5 pass; preprod feeds live; real cost per observation known |
| **Sun 13 Dec, to 15:00** | Frontend (4 pages). README (team, overview, addresses, how to run). Final `just test` with `CARDANO_INIT_REQUIRE_DEVNET=1` | Fresh clone builds, tests and runs the frontend from the README alone |
| **Sun 13 Dec, by 17:00** | Final form: repo URL + final commit SHA (+ hosted frontend URL if any) | Submitted with 1 h buffer |
| **Mon 14 – Tue 15** | Pitch PDF (and talk, if shortlisted). PDF uploaded to the repo by 15 Dec 18:00 UTC | Done |

**Cut line:** if time runs short, cut from the bottom.

| Must have | Should have | Stretch |
|---|---|---|
| feed Register/Observe, read, Settings params + pause, test_pool, devnet e2e, preprod deploy, README | Loan demo (both modes), attack simulator page, Minswap-source feed | Keeper bounty pool (sponsored feeds), batched multi-feed observe (withdraw-zero), multi-pool median feed, real Pyth Lazer anchor, feed retire, CIP-89 beacon discovery |

---

## 12. Pitch and profitability (for the 14 Dec PDF)

The only track asks for "a product/DApp on Cardano with the potential to be profitable", and says DeFi is most likely the right choice. Dwelt is DeFi infrastructure: lending, CDPs and prediction markets can't run without prices. The pitch has to answer three things plainly: **who pays, for what, and why serving them costs us little.**

### Story (four slides)
1. A lending market accepting MIN as collateral for an ADA loan needs a verifiable MIN/ADA price.
2. A temporary move in one pool can inflate a borrower's credit limit.
3. Dwelt checks the pool on-chain, averages confirmed prices over time and estimates the cost of moving the pool under explicit assumptions.
4. Live demo: trace a collateralized loan from the pool observations through the confirmed price to the on-chain lending action.

### Cardano already pays for price data

| Evidence | What it shows | Source |
|---|---|---|
| The 70M ADA infrastructure treasury withdrawal (ratified January 2026) pays partners including Pyth Network | The ecosystem pays for oracle coverage at treasury level | [Cryptonomist, 28 Nov 2025](https://en.cryptonomist.ch/2025/11/28/cardano-treasury-70-million/) |
| Intersect offers Cardano projects one free year of Pyth Pro, a paid subscription | Protocols are expected to pay for prices once the free year ends | [Intersect](https://intersectmbo.org/news/pyth-pro-on-cardano-subscription-offer) |
| Charli3 ceased operations in May 2026 | Paying a network of node operators is the cost that kills oracles | [charli3.io](https://charli3.io/) |
| PRIME lists "a second independent price-feed provider" among Cardano's gaps | Funders already want exactly this | [DailyCoin, 17 Sep 2026](https://dailycoin.com/cardanos-200m-defi-push-puts-evm-liquidity-in-focus/) |

What's paid for today covers the big tokens. Dwelt covers every token with a deep enough pool, and the price can be checked inside the contract.

### Who pays

| Customer | Why they pay |
|---|---|
| **Token projects** | A live, manipulation-resistant feed is what makes their token usable as collateral on lending markets. They are the most motivated payer: a feed is a listing requirement. |
| **Lending markets** (Liqwid-style) | A market could check a reporter's MIN/ADA, LQ/ADA or iUSD/ADA price against a Dwelt TWAP before increasing debt. Each pair needs its own liquidity and activity review. |
| **CDP and stablecoin protocols** | A second, independent source next to Pyth, so one bad feed can't liquidate their users. |
| **Prediction markets** | Settlement on Cardano token prices, without a single signer (Bodega's oracle exploit is the cautionary tale). |

### What we sell (reading stays free)

A consumer reads a feed as a reference input, so a read can't be charged on-chain. It shouldn't be: free reads are what make Dwelt the default. The money is in **keeping feeds fresh** and **watching them**. A feed nobody pays to update goes stale, and readers stop.

1. **Sponsored feeds (main revenue).** A sponsor pays to keep a feed observed at a set cadence, for example every 10 minutes. The money goes into the feed's keeper pool, and any keeper earns a fixed reward per valid observation. Dwelt takes a fee on top of the keeper cost (planned: 25%). The on-chain keeper pool is a stretch goal for this hackathon (§11).
2. **Dwelt Guard (subscription).** Off-chain alerts for a protocol's risk team: an operator feed drifting from Dwelt's anchor, a feed going stale, or a pool's depth falling below the protocol's own threshold.
3. **Ecosystem funding.** PRIME's grants and Cardano's treasury are the route to launch funding and the first integrations.

### Unit economics

On 12 December 2026, the first two tUSDM/ADA observations on Preprod used the same validator and sampling rules. The keeper attached the validator to the first transaction and referenced it from a separate, reusable output in the second. The [keeper rules](spec/README.md#native-oracle-implementation) preserve the feed identity and price transition.

| tUSDM/ADA transaction | Bytes | Fee in test ADA |
|---|---:|---:|
| [First observation, attached script](https://preprod.cardanoscan.io/transaction/cce24b137d27fb5d5e9d917393b298a27e10506871163ff8c241d3b1ad677222) | 5,513 | 0.450929 |
| [Publish reusable script](https://preprod.cardanoscan.io/transaction/1fd477f55ea61df295899e1831ed28d12e66e023b5a30d1bd252a080ca8a6978) | 5,064 | 0.378373 |
| [Second observation, referenced script](https://preprod.cardanoscan.io/transaction/fca5fc20832d4b44193b39d7ee5061a6160f3fbfbca67d5dbbb04be22d81a94c) | 776 | 0.317061 |

The second update cost 29.7% less. Publishing the script also reserved 21.562930 test ADA in the keeper's output. At this observed difference the publication fee is recovered in three updates. These two observations were during warm-up. History size affects fees, so use [longer measurements](spec/feed-research.md#cost-of-native-publication) for budgeting.

**What a feed costs per month** (30 days):

| Cadence | Observations | At 0.5 ADA each | At 0.2 ADA each (batched) |
|---|---|---|---|
| every 2 min | 21,600 | 10,800 ADA | 4,320 ADA |
| every 5 min | 8,640 | 4,320 ADA | 1,728 ADA |
| every 10 min | 4,320 | 2,160 ADA | 864 ADA |
| every 30 min | 1,440 | 720 ADA | 288 ADA |

**What this means:**
- **Cadence is the cost lever.** Long-tail collateral doesn't need 2-minute updates. A 10-minute feed with matching read limits suits most lending. Keepers can also observe more often when the price moves and less often when it's calm.
- **Batching cuts the cost.** Several feeds can be observed in one transaction if the checks run once in a shared "withdraw-zero" script, a standard Cardano pattern. That spreads the fixed fee and the script cost across feeds. Target: about 0.2 ADA per feed per observation (post-hackathon).
- **Example, at 10-minute cadence with the planned 25% fee:**
  - Unbatched: the sponsor pays ~2,700 ADA a month and Dwelt keeps ~540.
  - Batched: the sponsor pays ~1,080 ADA a month and Dwelt keeps ~216.

  This is a pricing hypothesis to test with token projects and lenders, not a quote.
- **Why the margin holds where Charli3's didn't:** Dwelt has no node operators to pay. The chain does the computation, and the only running cost is transaction fees, paid by whoever needs the feed fresh. Consumers can also run their own keepers.

### Answers to the obvious questions
- **"If reads are free, why would anyone pay?"** Because a feed that nobody updates goes stale, and every consumer's read fails. Whoever depends on the feed pays to keep it fresh.
- **"Why won't Minswap just add this?"** V2 is deployed and can't be changed. Adding history to every trade would also make every trader pay for it.
- **"Isn't this just a TWAP?"** The TWAP is the easy part. Dwelt's work is in the defences: authenticating the pool, the median-of-three confirmation, the speed limit, freshness checks, depth and cost-to-fake, and the anchor check. All of it is tested and runs on-chain.

---

## 13. Risks

| Risk | Response |
|---|---|
| Thin pools stay manipulable at a price | Report depth and cost-to-move; refuse pools below `min_depth`; let consumers set their own bar |
| Speed limit delays real crashes | Configurable per deployment; consumers choose window and margins; document the trade-off |
| Minswap batchers are permissioned (arbitrage speed depends on them) | Assume arbitrage per block in the maths, show the assumption, support other DEX sources later |
| Orcfax may still publish DEX-derived prices | Differentiator: no operators, verified in the contract, plus anchor mode |
| Someone else builds a TWAP at the hackathon | Win on the defences (confirmation, clamp, cost-to-fake, anchor) and tests |
| ContractsLibrary beta (template pins contracts-library-aiken v0.2.0 with `@contracts-library/meshjs` 0.2.0) | Don't bump versions mid-hackathon; bump both together only if forced |
| Feed UTxO contention between observe and reads | Reads use reference inputs; one observe per 2 min; off-chain retry |

---

## 14. Hackathon compliance checklist

- [x] Public repo, created after 12:00 UTC on 10 Dec, public from creation
- [x] First commit = cardano-init output, with ContractsLibrary (`--contracts-library`)
- [x] Kickoff form submitted (team Dwelt, repo URL, contact email)
- [ ] `just build` and `just test` pass, **devnet e2e included**, with our own validator tests
- [ ] Validators deployed to **preprod**; addresses and policy IDs in the README
- [ ] README: team members, project overview, how to run
- [ ] Frontend: one documented command (`just frontend`), `.env.example`, external Blockfrost/Koios key
- [ ] Mark pre-existing / open-source parts (ContractsLibrary Settings, template code, Minswap's datum type). Only new work is judged
- [ ] No text aimed at automated reviewers anywhere in the repo. Leave cardano-init's own `CLAUDE.md` / `AGENTS.md` as generated; add no AI-instruction files
- [ ] Final form by 13 Dec 18:00 UTC (repo URL, final commit SHA, optional hosted frontend)
- [ ] Pitch PDF in the repo by 15 Dec 18:00 UTC if not shortlisted

---

## 15. Glossary

- **TWAP:** time-weighted average price. Each price is weighted by how long it held.
- **Spot price:** the pool's price right now, `reserve_quote / reserve_base`.
- **Reference input:** a UTxO a transaction reads without spending it, so many readers can use it at once.
- **Keeper:** whoever sends the Observe transaction. Anyone can.
- **Confirmation:** the new price is the median of the old price and the last two samples, which are at least `min_gap` apart. A level only counts once it shows up twice in a row, once it has "dwelt".
- **Clamp / speed limit:** the maximum the confirmed price may move per minute.
- **Anchor:** using Dwelt's TWAP to accept or reject someone else's signed price.
- **Warm-up:** the first `warmup` confirmations, during which a feed can't be read.
- **Settings (ContractsLibrary):** a one-UTxO parameter store with propose → delayed apply.
- **Validity range:** the time window in which the ledger will accept a transaction; Dwelt's clock.
