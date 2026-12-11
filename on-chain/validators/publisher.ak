use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Script, from_script}
use cardano/assets.{
  AssetName, PolicyId, from_asset, from_lovelace, has_nft_strict, lovelace_of,
  tokens,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use conversion.{FxQuote, decode_fx, fx_datum}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}
use history.{bounds}

const marker = "FX"

pub type PublisherMint {
  Bootstrap { out_ix: Int }
}

pub type PublisherSpend {
  Update { out_ix: Int }
}

/// A one-shot report NFT pins the publisher, quote asset, and maximum age.
/// The owner attests to the source and its original observation time.
validator publisher(
  owner: VerificationKeyHash,
  seed: OutputReference,
  stable_policy: PolicyId,
  stable_name: AssetName,
  max_age_ms: Int,
) {
  mint(action: PublisherMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect valid_parameters(stable_policy, stable_name, max_age_ms)
    expect list.has(tx.extra_signatories, owner)
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(marker, 1)]
    expect Some(out) = list.at(tx.outputs, out_ix)
    timely_report(tx, report(out, policy), max_age_ms)
  }

  spend(
    _datum: Option<Data>,
    action: PublisherSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let Update { out_ix } = action
    expect valid_parameters(stable_policy, stable_name, max_age_ms)
    expect list.has(tx.extra_signatories, owner)
    let current = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = current.address.payment_credential
    expect dict.is_empty(tokens(tx.mint, policy))
    let previous = report(current, policy)
    expect Some(out) = list.at(tx.outputs, out_ix)
    let next = report(out, policy)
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

fn valid_parameters(policy: PolicyId, name: AssetName, max_age_ms: Int) -> Bool {
  bytearray.length(policy) == 28 && bytearray.length(name) <= 32 && max_age_ms > 0
}

fn report(out: Output, policy: PolicyId) -> FxQuote {
  expect out.address == from_script(policy)
  expect out.reference_script == None
  expect lovelace_of(out.value) > 0 && has_nft_strict(out.value, policy, marker)
  expect InlineDatum(data) = out.datum
  decode_fx(data)
}

fn timely_report(tx: Transaction, quote: FxQuote, max_age_ms: Int) -> Bool {
  let (lower, upper) = bounds(tx.validity_range)
  and {
    quote.observed_at > 0,
    quote.observed_at <= lower,
    upper <= quote.expires_at,
    quote.expires_at - quote.observed_at <= max_age_ms,
  }
}

const owner_key = #"22222222222222222222222222222222222222222222222222222222"

const stable_name = "USDM"

const max_age_ms = 300

const deposit = 3_000_000

fn quote(observed_at: Int, expires_at: Int) -> FxQuote {
  FxQuote { micro_usd: 990_000, observed_at, expires_at }
}

fn quote_output(observation: FxQuote, amount: Int) -> Output {
  Output {
    address: from_script(test_policy_id),
    value: from_lovelace(amount) |> assets.add(test_policy_id, marker, 1),
    datum: InlineDatum(fx_datum(observation)),
    reference_script: None,
  }
}

fn bootstrap_tx(observation: FxQuote) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    outputs: [quote_output(observation, deposit)],
    extra_signatories: [owner_key],
    mint: from_asset(test_policy_id, marker, 1),
    validity_range: interval.between(1000, 1200),
  }
}

fn update_tx(observation: FxQuote, amount: Int) -> Transaction {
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
  publisher.mint(
    owner_key,
    mock_output_reference(0),
    test_settings_policy,
    stable_name,
    max_age_ms,
    Bootstrap { out_ix: 0 },
    test_policy_id,
    tx,
  )
}

fn update(tx: Transaction) -> Bool {
  publisher.spend(
    owner_key,
    mock_output_reference(0),
    test_settings_policy,
    stable_name,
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

test publisher_requires_a_native_stable_asset_and_positive_age_limit() {
  and {
    valid_parameters(test_settings_policy, "", 300),
    !valid_parameters("", "", 300),
    !valid_parameters(test_settings_policy, stable_name, 0),
  }
}
