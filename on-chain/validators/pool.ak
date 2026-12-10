use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Inline, Script, VerificationKey, from_script}
use cardano/assets.{PolicyId, add, from_asset, from_lovelace, tokens}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use helpers.{mock_input, mock_output_reference}
use schema.{Asset, PoolDatum, ada}

pub const fixture_marker = "MSP"

pub const fixture_asset = "tDWLT"

pub const fixture_supply = 100_000_000_000

pub type PoolMint {
  Bootstrap { out_ix: Int }
}

pub type PoolSpend {
  SetReserves { out_ix: Int }
}

/// Owner-controlled integration fixture using the Minswap V2 datum format.
/// The reserve balances are explicit test inputs and do not implement a DEX.
validator fixture_pool(owner: VerificationKeyHash, seed: OutputReference) {
  mint(action: PoolMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect list.has(tx.extra_signatories, owner)
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
    expect
      dict.to_pairs(tokens(tx.mint, policy)) == [
        Pair(fixture_marker, 1), Pair(fixture_asset, fixture_supply),
      ]
    expect Some(output) = list.at(tx.outputs, out_ix)
    let pool = checked_output(output, policy)
    pool.pool_batching_stake_credential == Inline(VerificationKey(owner))
  }

  spend(
    datum: Option<PoolDatum>,
    action: PoolSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let SetReserves { out_ix } = action
    expect Some(old) = datum
    expect list.has(tx.extra_signatories, owner)
    let own = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = own.address.payment_credential
    expect old == checked_output(own, policy)
    expect Some(output) = list.at(tx.outputs, out_ix)
    let next = checked_output(output, policy)
    next == PoolDatum {
      ..old,
      reserve_a: next.reserve_a,
      reserve_b: next.reserve_b,
    }
  }

  else(_) {
    fail
  }
}

fn checked_output(output: Output, policy: PolicyId) -> PoolDatum {
  expect output.address == from_script(policy)
  expect output.reference_script == None
  expect InlineDatum(data) = output.datum
  expect pool: PoolDatum = data
  expect pool.asset_a == ada
  expect pool.asset_b == Asset { policy_id: policy, asset_name: fixture_asset }
  expect pool.reserve_a > 0 && pool.reserve_b > 0
  let expected_value = from_lovelace(pool.reserve_a)
    |> add(policy, fixture_marker, 1)
    |> add(policy, fixture_asset, pool.reserve_b)
  expect output.value == expected_value
  pool
}

const fixture_test_owner =
  #"44444444444444444444444444444444444444444444444444444444"

const fixture_test_policy =
  #"55555555555555555555555555555555555555555555555555555555"

fn example_pool() -> PoolDatum {
  PoolDatum {
    pool_batching_stake_credential: Inline(VerificationKey(fixture_test_owner)),
    asset_a: ada,
    asset_b: Asset { policy_id: fixture_test_policy, asset_name: fixture_asset },
    total_liquidity: 10,
    reserve_a: 50_000_000,
    reserve_b: 25_000_000,
    base_fee_a_numerator: 30,
    base_fee_b_numerator: 30,
    fee_sharing_numerator_opt: None,
    allow_dynamic_fee: False,
  }
}

fn example_output(pool: PoolDatum) -> Output {
  Output {
    address: from_script(fixture_test_policy),
    value: from_lovelace(pool.reserve_a)
      |> add(fixture_test_policy, fixture_marker, 1)
      |> add(fixture_test_policy, fixture_asset, pool.reserve_b),
    datum: InlineDatum(pool),
    reference_script: None,
  }
}

test fixture_bootstrap_mints_marker_and_demo_asset() {
  let seed = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    extra_signatories: [fixture_test_owner],
    outputs: [example_output(example_pool())],
    mint: from_asset(fixture_test_policy, fixture_marker, 1)
      |> add(fixture_test_policy, fixture_asset, fixture_supply),
  }
  fixture_pool.mint(
    fixture_test_owner,
    seed,
    Bootstrap { out_ix: 0 },
    fixture_test_policy,
    tx,
  )
}

test fixture_owner_updates_backed_reserves() {
  let old = example_pool()
  let updated = PoolDatum { ..old, reserve_a: old.reserve_a + 1_000_000 }
  let own_ref = mock_output_reference(1)
  let tx = Transaction {
    ..placeholder,
    inputs: [Input { output_reference: own_ref, output: example_output(old) }],
    extra_signatories: [fixture_test_owner],
    outputs: [example_output(updated)],
  }
  fixture_pool.spend(
    fixture_test_owner,
    mock_output_reference(0),
    Some(old),
    SetReserves { out_ix: 0 },
    own_ref,
    tx,
  )
}
