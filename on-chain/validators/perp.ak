use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use aiken/math.{max, min}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}
use reader.{read_price}
use schema.{Asset, Checkpoint, FeedDatum, ada, price_scale}

pub type Side {
  Long
  Short
}

pub type MarketDatum {
  Offer { owner: VerificationKeyHash }
  Position {
    trader: VerificationKeyHash,
    lp: VerificationKeyHash,
    side: Side,
    size: Int,
    entry_price: Int,
    margin: Int,
    reserve: Int,
  }
}

pub type MarketAction {
  Withdraw
  Open { trader: VerificationKeyHash, side: Side, size: Int, margin: Int }
  AddMargin { amount: Int }
  Close
}

validator perp(
  feed_policy: PolicyId,
  feed_name: AssetName,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
) {
  spend(
    datum: Option<MarketDatum>,
    action: MarketAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // One script spending input makes each ADA payout belong to one settlement,
    // even when different markets or applications use the same credentials.
    expect [input] = list.filter(
      tx.inputs,
      fn(candidate) {
        when candidate.output.address.payment_credential is {
          Script(_) -> True
          VerificationKey(_) -> False
        }
      },
    )
    expect input.output_reference == own_ref
    let Input { output: current, .. } = input
    expect InlineDatum(_) = current.datum
    expect Some(state) = datum
    let market_outputs = list.filter(
      tx.outputs,
      fn(output) {
        output.address.payment_credential == current.address.payment_credential
      },
    )
    when (state, action) is {
      (Offer { owner }, Withdraw) -> {
        let reserve = lovelace_of(current.value)
        expect reserve > 0 && current.value == from_lovelace(reserve)
        expect [] = market_outputs
        signed(tx, owner) && paid_to(tx.outputs, owner) >= reserve
      }
      (Offer { owner }, Open { trader, side, size, margin }) -> {
        let reserve = lovelace_of(current.value)
        expect current.value == from_lovelace(reserve)
        expect signed(tx, trader)
        let entry_price = market_price(
          tx,
          feed_policy,
          feed_name,
          window_ms,
          max_staleness_ms,
          warmup,
        )
        expect margin > 0 && position_fits(size, entry_price, reserve)
        expect [continuation] = market_outputs
        continues(
          continuation,
          current.address,
          reserve + margin,
          Position {
            trader,
            lp: owner,
            side,
            size,
            entry_price,
            margin,
            reserve,
          },
        )
      }
      (
        Position { trader, lp, side, size, entry_price, margin, reserve },
        AddMargin { amount },
      ) -> {
        expect
          amount > 0 && margin > 0 && position_fits(size, entry_price, reserve)
        expect current.value == from_lovelace(margin + reserve)
        expect signed(tx, trader)
        expect [continuation] = market_outputs
        continues(
          continuation,
          current.address,
          margin + reserve + amount,
          Position {
            trader,
            lp,
            side,
            size,
            entry_price,
            margin: margin + amount,
            reserve,
          },
        )
      }
      (Position { trader, lp, side, size, entry_price, margin, reserve }, Close) -> {
        expect margin > 0 && position_fits(size, entry_price, reserve)
        expect current.value == from_lovelace(margin + reserve)
        expect signed(tx, trader)
        expect [] = market_outputs
        let exit_price = market_price(
          tx,
          feed_policy,
          feed_name,
          window_ms,
          max_staleness_ms,
          warmup,
        )
        let Pair(trader_amount, lp_amount) = settlement(
          side,
          size,
          entry_price,
          exit_price,
          margin,
          reserve,
        )
        if trader == lp {
          paid_to(tx.outputs, trader) >= trader_amount + lp_amount
        } else {
          and {
            paid_to(tx.outputs, trader) >= trader_amount,
            paid_to(tx.outputs, lp) >= lp_amount,
          }
        }
      }
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

fn market_price(
  tx: Transaction,
  feed_policy: PolicyId,
  feed_name: AssetName,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
) -> Int {
  let reading = read_price(
    tx,
    feed_policy,
    feed_name,
    window_ms,
    max_staleness_ms,
    warmup,
  )
  expect reading.quote == ada
  reading.price
}

fn position_fits(size: Int, entry_price: Int, reserve: Int) -> Bool {
  let scaled_notional = size * entry_price
  and {
    size > 0,
    entry_price > 0,
    scaled_notional >= price_scale,
    scaled_notional <= reserve * price_scale,
  }
}

fn signed(tx: Transaction, owner: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, owner)
}

fn continues(
  output: Output,
  address: Address,
  lovelace: Int,
  state: MarketDatum,
) -> Bool {
  let expected: Data = state
  expect InlineDatum(actual) = output.datum
  and {
    output.address == address,
    output.value == from_lovelace(lovelace),
    actual == expected,
  }
}

fn paid_to(outputs: List<Output>, owner: VerificationKeyHash) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address.payment_credential == VerificationKey(owner) {
        total + lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

fn settlement(
  side: Side,
  size: Int,
  entry_price: Int,
  exit_price: Int,
  margin: Int,
  reserve: Int,
) -> Pair<Int, Int> {
  let delta = when side is {
    Long -> exit_price - entry_price
    Short -> entry_price - exit_price
  }
  let scaled_pnl = size * delta
  // Round toward zero in lovelace on both sides of the entry price.
  let pnl = if scaled_pnl < 0 {
    -(-scaled_pnl / price_scale)
  } else {
    scaled_pnl / price_scale
  }
  let bounded_pnl = max(-margin, min(reserve, pnl))
  Pair(margin + bounded_pnl, reserve - bounded_pnl)
}

const lp_key = #"22222222222222222222222222222222222222222222222222222222"

const trader_key = #"33333333333333333333333333333333333333333333333333333333"

const market_id = #"44444444444444444444444444444444444444444444444444444444"

const feed_name = "feed"

const entry_price = 2 * price_scale

const test_size = 3_000_000

const test_margin = 3_000_000

const test_reserve = 8_000_000

fn output(address: Address, funds: Int, datum: Option<Data>) -> Output {
  Output {
    address,
    value: from_lovelace(funds),
    datum: when datum is {
      Some(data) -> InlineDatum(data)
      None -> NoDatum
    },
    reference_script: None,
  }
}

fn offer() -> MarketDatum {
  Offer { owner: lp_key }
}

fn position(trader: VerificationKeyHash, side: Side, margin: Int) -> MarketDatum {
  Position {
    trader,
    lp: lp_key,
    side,
    size: test_size,
    entry_price,
    margin,
    reserve: test_reserve,
  }
}

fn market_output(funds: Int, datum: MarketDatum) -> Output {
  let data: Data = datum
  output(address.from_script(market_id), funds, Some(data))
}

fn state_input(state: MarketDatum, funds: Int) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: market_output(funds, state),
  }
}

fn with_price(tx: Transaction, price: Int) -> Transaction {
  with_quote_price(tx, price, ada)
}

fn with_quote_price(tx: Transaction, price: Int, quote: Asset) -> Transaction {
  let feed: Data = FeedDatum {
    base: Asset { policy_id: test_policy_id, asset_name: "base" },
    quote,
    price,
    last_obs: 10_000,
    last_obs_upper: 10_010,
    confirmations: 2,
    cumulative: price * 1000,
    pending_price: price,
    depth: 100_000_000,
    checkpoints: [
      Checkpoint { time: 10_000, cumulative: price * 1000 },
      Checkpoint { time: 9000, cumulative: 0 },
    ],
  }
  let feed_output = output(
    address.from_script(test_settings_policy),
    2_000_000,
    Some(feed),
  )
  let oracle_input = Input {
    output_reference: mock_output_reference(2),
    output: Output {
      ..feed_output,
      value: assets.add(feed_output.value, test_settings_policy, feed_name, 1),
    },
  }
  Transaction { ..tx, reference_inputs: [oracle_input] }
}

fn spending_tx(
  state: MarketDatum,
  funds: Int,
  owner: VerificationKeyHash,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(1)), state_input(state, funds)],
    extra_signatories: [owner],
    validity_range: interval.between(11_000, 12_000),
  }
}

fn validate(state: MarketDatum, action: MarketAction, tx: Transaction) -> Bool {
  perp.spend(
    test_settings_policy,
    feed_name,
    1000,
    9000,
    2,
    Some(state),
    action,
    mock_output_reference(0),
    tx,
  )
}

test lp_withdraws_offer_without_oracle() {
  let state = offer()
  let tx = spending_tx(state, test_reserve, lp_key)
  let recipient = address.with_delegation_key(
    address.from_verification_key(lp_key),
    trader_key,
  )
  validate(
    state,
    Withdraw,
    Transaction { ..tx, outputs: [output(recipient, test_reserve, None)] },
  )
}

test trader_opens_from_fresh_ada_feed() {
  let state = offer()
  let tx = spending_tx(state, test_reserve, trader_key)
    |> with_price(entry_price)
  validate(
    state,
    Open {
      trader: trader_key,
      side: Long,
      size: test_size,
      margin: test_margin,
    },
    Transaction {
      ..tx,
      outputs: [
        market_output(
          test_reserve + test_margin,
          position(trader_key, Long, test_margin),
        ),
      ],
    },
  )
}

test trader_can_add_margin_without_oracle() {
  let state = position(trader_key, Short, test_margin)
  let additional = 2_000_000
  let tx = spending_tx(state, test_reserve + test_margin, trader_key)
  validate(
    state,
    AddMargin { amount: additional },
    Transaction {
      ..tx,
      outputs: [
        market_output(
          test_reserve + test_margin + additional,
          position(trader_key, Short, test_margin + additional),
        ),
      ],
    },
  )
}

test trader_closes_long_using_fresh_price() {
  let state = position(trader_key, Long, test_margin)
  let tx = spending_tx(state, test_reserve + test_margin, trader_key)
    |> with_price(3 * price_scale)
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      outputs: [
        output(address.from_verification_key(trader_key), 6_000_000, None),
        output(address.from_verification_key(lp_key), 5_000_000, None),
      ],
    },
  )
}

test trader_closes_short_using_fresh_price() {
  let state = position(trader_key, Short, test_margin)
  let tx = spending_tx(state, test_reserve + test_margin, trader_key)
    |> with_price(price_scale)
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      outputs: [
        output(address.from_verification_key(trader_key), 6_000_000, None),
        output(address.from_verification_key(lp_key), 5_000_000, None),
      ],
    },
  )
}

test trader_cannot_close_using_stale_price() fail {
  let state = position(trader_key, Long, test_margin)
  let tx = spending_tx(state, test_reserve + test_margin, trader_key)
    |> with_price(3 * price_scale)
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      validity_range: interval.between(11_000, 19_001),
      outputs: [
        output(address.from_verification_key(trader_key), 6_000_000, None),
        output(address.from_verification_key(lp_key), 5_000_000, None),
      ],
    },
  )
}

test market_requires_ada_quote() fail {
  let state = offer()
  let quote = Asset { policy_id: test_policy_id, asset_name: "other quote" }
  let tx = spending_tx(state, test_reserve, trader_key)
    |> with_quote_price(entry_price, quote)
  validate(
    state,
    Open {
      trader: trader_key,
      side: Long,
      size: test_size,
      margin: test_margin,
    },
    Transaction {
      ..tx,
      outputs: [
        market_output(
          test_reserve + test_margin,
          position(trader_key, Long, test_margin),
        ),
      ],
    },
  )
}

test close_combines_payouts_to_a_shared_payment_key() {
  let funds = test_reserve + test_margin
  let state = position(lp_key, Long, test_margin)
  let tx = spending_tx(state, funds, lp_key) |> with_price(3 * price_scale)
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      outputs: [output(address.from_verification_key(lp_key), funds, None)],
    },
  )
}

test open_needs_notional_funded_by_reserve() {
  and {
    position_fits(test_size, entry_price, 6_000_000),
    !position_fits(test_size, entry_price, 5_999_999),
    !position_fits(1, price_scale - 1, test_reserve),
    !position_fits(0, entry_price, test_reserve),
  }
}

test settlement_caps_profit_and_loss_at_posted_collateral() {
  and {
    settlement(
      Long,
      test_size,
      entry_price,
      6 * price_scale,
      test_margin,
      test_reserve,
    ) == Pair(test_margin + test_reserve, 0),
    settlement(
      Short,
      test_size,
      entry_price,
      4 * price_scale,
      test_margin,
      test_reserve,
    ) == Pair(0, test_margin + test_reserve),
  }
}

test settlement_rounds_fractional_gains_and_losses_toward_zero() {
  let two_and_half = 2 * price_scale + price_scale / 2
  let three_and_half = 3 * price_scale + price_scale / 2
  let one_and_half = price_scale + price_scale / 2
  and {
    settlement(
      Long,
      1,
      two_and_half,
      three_and_half - 1,
      test_margin,
      test_reserve,
    ) == Pair(test_margin, test_reserve),
    settlement(
      Long,
      1,
      two_and_half,
      one_and_half + 1,
      test_margin,
      test_reserve,
    ) == Pair(test_margin, test_reserve),
  }
}
