use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Script, from_script}
use cardano/assets.{
  PolicyId, from_asset, from_lovelace, has_nft_strict, lovelace_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use conversion.{FxQuote, decode_fx, fx_datum}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}

pub const fixture_marker = "FX"

pub type FxMint {
  Bootstrap { out_ix: Int }
}

pub type FxSpend {
  Update { out_ix: Int }
}

validator fixture_fx(owner: VerificationKeyHash, seed: OutputReference) {
  mint(action: FxMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect list.has(tx.extra_signatories, owner)
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(fixture_marker, 1)]
    expect Some(output) = list.at(tx.outputs, out_ix)
    checked_quote(output, policy).micro_usd > 0
  }

  spend(
    _datum: Option<Data>,
    action: FxSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let Update { out_ix } = action
    expect list.has(tx.extra_signatories, owner)
    let current = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = current.address.payment_credential
    let old = checked_quote(current, policy)
    expect Some(output) = list.at(tx.outputs, out_ix)
    let next = checked_quote(output, policy)
    next.observed_at > old.observed_at && lovelace_of(output.value) >= lovelace_of(
      current.value,
    )
  }

  else(_) {
    fail
  }
}

fn checked_quote(output: Output, policy: PolicyId) -> FxQuote {
  expect output.address == from_script(policy)
  expect has_nft_strict(output.value, policy, fixture_marker)
  expect InlineDatum(data) = output.datum
  decode_fx(data)
}

fn test_output(quote: FxQuote) -> Output {
  Output {
    address: from_script(test_policy_id),
    value: from_lovelace(3_000_000)
      |> assets.add(test_policy_id, fixture_marker, 1),
    datum: InlineDatum(fx_datum(quote)),
    reference_script: None,
  }
}

test fixture_owner_mints_and_locks_one_marker() {
  let seed_ref = mock_output_reference(0)
  let quote = FxQuote {
    micro_usd: 1_000_000,
    observed_at: 300,
    expires_at: 500,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed_ref)],
    extra_signatories: [test_settings_policy],
    outputs: [test_output(quote)],
    mint: from_asset(test_policy_id, fixture_marker, 1),
  }
  fixture_fx.mint(
    test_settings_policy,
    seed_ref,
    Bootstrap { out_ix: 0 },
    test_policy_id,
    tx,
  )
}

test fixture_owner_advances_quote_without_minting() {
  let previous = FxQuote {
    micro_usd: 1_000_000,
    observed_at: 300,
    expires_at: 500,
  }
  let next = FxQuote { micro_usd: 990_000, observed_at: 450, expires_at: 650 }
  let own_ref = mock_output_reference(1)
  let tx = Transaction {
    ..placeholder,
    inputs: [Input { output_reference: own_ref, output: test_output(previous) }],
    extra_signatories: [test_settings_policy],
    outputs: [test_output(next)],
  }
  fixture_fx.spend(
    test_settings_policy,
    mock_output_reference(0),
    Some(fx_datum(previous)),
    Update { out_ix: 0 },
    own_ref,
    tx,
  )
}
