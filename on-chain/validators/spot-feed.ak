use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Script, from_script}
use cardano/assets.{PolicyId, from_asset, from_lovelace, lovelace_of, tokens}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use helpers.{mock_input, mock_output_reference, test_policy_id}
use spot.{
  SpotReport, is_report_output, marker, mock_report_datum, read_report,
  timely_report,
}

pub type SpotFeedMint {
  Bootstrap { out_ix: Int }
}

pub type SpotFeedSpend {
  Update { out_ix: Int }
}

/// The owner attests to the direct ADA/USD price in microdollars per ADA
/// and its original source observation time. AD identifies the unique report.
validator spot_feed(
  owner: VerificationKeyHash,
  seed: OutputReference,
  max_age_ms: Int,
) {
  mint(action: SpotFeedMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect max_age_ms > 0
    expect list.has(tx.extra_signatories, owner)
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(marker, 1)]
    expect Some(out) = list.at(tx.outputs, out_ix)
    expect is_report_output(out, policy)
    timely_report(tx, read_report(out), max_age_ms)
  }

  spend(
    _datum: Option<Data>,
    action: SpotFeedSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let Update { out_ix } = action
    expect max_age_ms > 0
    expect list.has(tx.extra_signatories, owner)
    let current = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = current.address.payment_credential
    expect dict.is_empty(tokens(tx.mint, policy))
    expect is_report_output(current, policy)
    let previous = read_report(current)
    expect Some(out) = list.at(tx.outputs, out_ix)
    expect is_report_output(out, policy)
    let next = read_report(out)
    and {
      lovelace_of(out.value) >= lovelace_of(current.value),
      next.observed_at > previous.observed_at,
      timely_report(tx, next, max_age_ms),
    }
  }

  else(_) {
    fail
  }
}

const owner_key = #"22222222222222222222222222222222222222222222222222222222"

const max_age_ms = 300

const deposit = 3_000_000

fn quote(observed_at: Int, expires_at: Int) -> SpotReport {
  SpotReport { micro_usd: 473_201, observed_at, expires_at }
}

fn quote_output(observation: SpotReport, amount: Int) -> Output {
  Output {
    address: from_script(test_policy_id),
    value: from_lovelace(amount) |> assets.add(test_policy_id, marker, 1),
    datum: InlineDatum(mock_report_datum(observation, 6)),
    reference_script: None,
  }
}

fn bootstrap_tx(observation: SpotReport) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    outputs: [quote_output(observation, deposit)],
    extra_signatories: [owner_key],
    mint: from_asset(test_policy_id, marker, 1),
    validity_range: interval.between(1000, 1200),
  }
}

fn update_tx(observation: SpotReport, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: mock_output_reference(1),
        output: quote_output(quote(700, 900), deposit),
      },
    ],
    outputs: [quote_output(observation, amount)],
    extra_signatories: [owner_key],
    validity_range: interval.between(1000, 1200),
  }
}

fn bootstrap(tx: Transaction) -> Bool {
  spot_feed.mint(
    owner_key,
    mock_output_reference(0),
    max_age_ms,
    Bootstrap { out_ix: 0 },
    test_policy_id,
    tx,
  )
}

fn update(tx: Transaction) -> Bool {
  spot_feed.spend(
    owner_key,
    mock_output_reference(0),
    max_age_ms,
    None,
    Update { out_ix: 0 },
    mock_output_reference(1),
    tx,
  )
}

test owner_bootstraps_at_inclusive_freshness_boundaries() {
  bootstrap(bootstrap_tx(quote(900, 1200)))
}

test owner_updates_an_expired_report_and_can_add_ada() {
  update(update_tx(quote(950, 1250), deposit + 1_000_000))
}

test bootstrap_requires_the_configured_seed_input() fail {
  let tx = bootstrap_tx(quote(950, 1250))
  bootstrap(
    Transaction { ..tx, inputs: [mock_input(mock_output_reference(1))] },
  )
}

test bootstrap_mints_one_report_marker() fail {
  let tx = bootstrap_tx(quote(950, 1250))
  bootstrap(Transaction { ..tx, mint: from_asset(test_policy_id, marker, 2) })
}

test updating_the_report_requires_owner_authorization() fail {
  let tx = update_tx(quote(950, 1250), deposit)
  update(Transaction { ..tx, extra_signatories: [] })
}

test publish_rejects_an_observation_from_after_the_validity_start() fail {
  bootstrap(bootstrap_tx(quote(1001, 1200)))
}

test update_requires_the_report_to_cover_the_full_validity_interval() fail {
  update(update_tx(quote(950, 1199), deposit))
}

test publish_requires_expiry_within_the_maximum_age() fail {
  bootstrap(bootstrap_tx(quote(950, 1251)))
}

test publish_requires_finite_transaction_validity() fail {
  let tx = bootstrap_tx(quote(950, 1250))
  bootstrap(Transaction { ..tx, validity_range: interval.after(1000) })
}

test cannot_republish_the_same_observation_with_a_new_expiry() fail {
  let tx = update_tx(quote(700, 1000), deposit)
  update(Transaction { ..tx, validity_range: interval.between(950, 1000) })
}

test publisher_keeps_its_locked_ada() fail {
  update(update_tx(quote(950, 1250), deposit - 1))
}

test publisher_requires_microdollar_precision() fail {
  let report = quote(950, 1250)
  let tx = bootstrap_tx(report)
  let output = quote_output(report, deposit)
  bootstrap(
    Transaction {
      ..tx,
      outputs: [
        Output { ..output, datum: InlineDatum(mock_report_datum(report, 5)) },
      ],
    },
  )
}

test a_nonpositive_price_is_rejected() fail {
  bootstrap(bootstrap_tx(SpotReport { ..quote(950, 1250), micro_usd: 0 }))
}
