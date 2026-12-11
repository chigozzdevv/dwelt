use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}
use margin.{equity_change, liquidatable, payouts, valid_open}
use spot.{
  SpotMarket, SpotReport, confirmed_outage, mark, marker, mock_report_datum,
}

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
  Liquidate
  MutualRefund
  OutageRefund
}

validator spot_perp(market: SpotMarket) {
  spend(
    datum: Option<MarketDatum>,
    action: MarketAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // Restrict each transaction to one script input so terminal payouts are
    // attributed to exactly one obligation, even across markets.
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
    let current = input.output
    expect InlineDatum(_) = current.datum
    expect Some(state) = datum
    let market_outputs = list.filter(
      tx.outputs,
      fn(output) {
        output.address.payment_credential == current.address.payment_credential
      },
    )
    when state is {
      Offer { owner } -> {
        let reserve = lovelace_of(current.value)
        expect reserve > 0 && current.value == from_lovelace(reserve)
        when action is {
          Withdraw -> {
            expect [] = market_outputs
            signed(tx, owner) && paid_to(tx.outputs, owner) >= reserve
          }
          Open { trader, side, size, margin } -> {
            expect signed(tx, trader)
            expect
              valid_open(
                size,
                margin,
                reserve,
                market.max_leverage,
                market.maintenance_bps,
              )
            let entry_price = mark(tx, market)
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
          _ -> False
        }
      }
      Position { trader, lp, side, size, entry_price, margin, reserve } -> {
        expect entry_price > 0
        expect
          valid_open(
            size,
            margin,
            reserve,
            market.max_leverage,
            market.maintenance_bps,
          )
        expect current.value == from_lovelace(margin + reserve)
        when action is {
          AddMargin { amount } -> {
            expect amount > 0 && signed(tx, trader)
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
          Close | Liquidate -> {
            expect [] = market_outputs
            let exit_price = mark(tx, market)
            let direction_delta = when side is {
              Long -> exit_price - entry_price
              Short -> entry_price - exit_price
            }
            let scaled_pnl = equity_change(
              size,
              direction_delta,
              exit_price,
              margin,
              reserve,
            )
            expect
              if action == Close {
                signed(tx, trader)
              } else {
                !list.is_empty(tx.extra_signatories) && liquidatable(
                  scaled_pnl,
                  exit_price,
                  size,
                  margin,
                  market.maintenance_bps,
                )
              }
            let Pair(trader_amount, lp_amount) = payouts(
              scaled_pnl,
              exit_price,
              margin,
              reserve,
            )
            pays_participants(tx.outputs, trader, lp, trader_amount, lp_amount)
          }
          MutualRefund | OutageRefund -> {
            expect [] = market_outputs
            let trader_signed = signed(tx, trader)
            let lp_signed = signed(tx, lp)
            expect
              if action == MutualRefund {
                trader_signed && lp_signed
              } else {
                ( trader_signed || lp_signed ) && confirmed_outage(tx, market)
              }
            pays_participants(tx.outputs, trader, lp, margin, reserve)
          }
          _ -> False
        }
      }
    }
  }

  else(_) {
    fail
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

fn pays_participants(
  outputs: List<Output>,
  trader: VerificationKeyHash,
  lp: VerificationKeyHash,
  trader_amount: Int,
  lp_amount: Int,
) -> Bool {
  if trader == lp {
    paid_to(outputs, trader) >= trader_amount + lp_amount
  } else {
    and {
      paid_to(outputs, trader) >= trader_amount,
      paid_to(outputs, lp) >= lp_amount,
    }
  }
}

const lp_key = #"22222222222222222222222222222222222222222222222222222222"

const trader_key = #"33333333333333333333333333333333333333333333333333333333"

const perp_hash = #"44444444444444444444444444444444444444444444444444444444"

const keeper_key = #"66666666666666666666666666666666666666666666666666666666"

const test_market =
  SpotMarket {
    feed_script_hash: test_settings_policy,
    feed_policy: test_settings_policy,
    feed_name: marker,
    max_staleness_ms: 9_000,
    max_leverage: 4,
    maintenance_bps: 1000,
    outage_ms: 20_000,
  }

const size = 10_000_000

const margin = 5_000_000

const reserve = 20_000_000

const entry_price = 630_000_000_000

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

fn market_output(funds: Int, state: MarketDatum) -> Output {
  let data: Data = state
  output(address.from_script(perp_hash), funds, Some(data))
}

fn spot_input(micro_usd: Int, expires_at: Int) -> Input {
  let report = SpotReport { micro_usd, observed_at: 10_000, expires_at }
  Input {
    output_reference: mock_output_reference(3),
    output: Output {
      ..output(
        address.from_script(test_settings_policy),
        3_000_000,
        Some(mock_report_datum(report, 6)),
      ),
      value: from_lovelace(3_000_000)
        |> assets.add(test_settings_policy, marker, 1),
    },
  }
}

fn position(side: Side, current_margin: Int) -> MarketDatum {
  Position {
    trader: trader_key,
    lp: lp_key,
    side,
    size,
    entry_price,
    margin: current_margin,
    reserve,
  }
}

fn spending_tx(
  state: MarketDatum,
  funds: Int,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      mock_input(mock_output_reference(1)),
      Input {
        output_reference: mock_output_reference(0),
        output: market_output(funds, state),
      },
    ],
    extra_signatories: signers,
    validity_range: interval.between(11_000, 12_000),
  }
}

fn participant_outputs(trader_funds: Int, lp_funds: Int) -> List<Output> {
  let receives_lp = output(
    address.from_verification_key(lp_key),
    lp_funds,
    None,
  )
  if trader_funds == 0 {
    [receives_lp]
  } else {
    [
      output(address.from_verification_key(trader_key), trader_funds, None),
      receives_lp,
    ]
  }
}

fn validate(state: MarketDatum, action: MarketAction, tx: Transaction) -> Bool {
  spot_perp.spend(
    test_market,
    Some(state),
    action,
    mock_output_reference(0),
    tx,
  )
}

test open_stores_the_scaled_direct_report_as_its_entry_price() {
  let state = Offer { owner: lp_key }
  let tx = spending_tx(state, reserve, [trader_key])
  validate(
    state,
    Open { trader: trader_key, side: Long, size, margin },
    Transaction {
      ..tx,
      reference_inputs: [spot_input(630_000, 13_000)],
      outputs: [market_output(margin + reserve, position(Long, margin))],
    },
  )
}

test close_uses_exit_usd_price_as_payout_denominator() {
  let state = position(Long, margin)
  let tx = spending_tx(state, margin + reserve, [trader_key])
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      reference_inputs: [spot_input(540_000, 13_000)],
      outputs: participant_outputs(3_333_334, 21_666_666),
    },
  )
}

test close_checks_report_through_transaction_upper_bound() fail {
  let state = position(Long, margin)
  let tx = spending_tx(state, margin + reserve, [trader_key])
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      reference_inputs: [spot_input(540_000, 11_999)],
      outputs: participant_outputs(3_333_334, 21_666_666),
    },
  )
}

test an_unrelated_signer_can_liquidate_below_maintenance() {
  let state = position(Long, margin)
  let tx = spending_tx(state, margin + reserve, [keeper_key])
  validate(
    state,
    Liquidate,
    Transaction {
      ..tx,
      reference_inputs: [spot_input(420_000, 13_000)],
      outputs: participant_outputs(0, margin + reserve),
    },
  )
}

test liquidation_waits_for_maintenance_threshold() fail {
  let state = position(Long, margin)
  let tx = spending_tx(state, margin + reserve, [keeper_key])
  validate(
    state,
    Liquidate,
    Transaction {
      ..tx,
      reference_inputs: [spot_input(630_000, 13_000)],
      outputs: participant_outputs(margin, reserve),
    },
  )
}

test add_margin_requires_no_live_price() {
  let state = position(Short, margin)
  let tx = spending_tx(state, margin + reserve, [trader_key])
  let top_up = 2_000_000
  validate(
    state,
    AddMargin { amount: top_up },
    Transaction {
      ..tx,
      outputs: [
        market_output(
          margin + reserve + top_up,
          position(Short, margin + top_up),
        ),
      ],
    },
  )
}

test participants_agree_to_refund_posted_collateral_without_prices() {
  let posted_margin = margin + 2_000_000
  let state = position(Short, posted_margin)
  let tx = spending_tx(state, posted_margin + reserve, [lp_key, trader_key])
  validate(
    state,
    MutualRefund,
    Transaction { ..tx, outputs: participant_outputs(posted_margin, reserve) },
  )
}

test lp_recovers_after_pinned_report_expiry_and_outage_delay() {
  let state = position(Short, margin)
  let tx = spending_tx(state, margin + reserve, [lp_key])
  validate(
    state,
    OutageRefund,
    Transaction {
      ..tx,
      validity_range: interval.between(33_000, 34_000),
      reference_inputs: [spot_input(630_000, 13_000)],
      outputs: participant_outputs(margin, reserve),
    },
  )
}

test early_outage_refund_waits_through_full_delay() fail {
  let state = position(Short, margin)
  let tx = spending_tx(state, margin + reserve, [lp_key])
  validate(
    state,
    OutageRefund,
    Transaction {
      ..tx,
      validity_range: interval.between(32_999, 34_000),
      reference_inputs: [spot_input(630_000, 13_000)],
      outputs: participant_outputs(margin, reserve),
    },
  )
}

test close_requires_the_pinned_report_policy() fail {
  let state = position(Long, margin)
  let tx = spending_tx(state, margin + reserve, [trader_key])
  let input = spot_input(630_000, 13_000)
  let other_report = Input {
    ..input,
    output: Output {
      ..input.output,
      address: address.from_script(test_policy_id),
      value: from_lovelace(3_000_000) |> assets.add(test_policy_id, marker, 1),
    },
  }
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      reference_inputs: [other_report],
      outputs: participant_outputs(margin, reserve),
    },
  )
}

test outage_uses_market_freshness_when_shorter_than_publisher_expiry() {
  let state = position(Short, margin)
  let tx = spending_tx(state, margin + reserve, [lp_key])
  validate(
    state,
    OutageRefund,
    Transaction {
      ..tx,
      validity_range: interval.between(39_000, 40_000),
      reference_inputs: [spot_input(630_000, 41_000)],
      outputs: participant_outputs(margin, reserve),
    },
  )
}

test close_rejects_a_report_past_market_age_even_before_publisher_expiry() fail {
  let state = position(Short, margin)
  let tx = spending_tx(state, margin + reserve, [trader_key])
  validate(
    state,
    Close,
    Transaction {
      ..tx,
      validity_range: interval.between(18_000, 19_001),
      reference_inputs: [spot_input(630_000, 41_000)],
      outputs: participant_outputs(margin, reserve),
    },
  )
}
