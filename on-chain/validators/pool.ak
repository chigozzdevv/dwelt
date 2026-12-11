use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Inline, Script, VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace, tokens}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use helpers.{mock_input, mock_output_reference}
use history.{bounds}
use reader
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

pub type TestPoolSpend {
  Swap { a_to_b: Bool, amount_in: Int, min_out: Int, out_ix: Int }
  Deposit { out_ix: Int }
}

pub type TestReport {
  TestReport { price: Int, observed_at: Int }
}

/// Local test pool with owner-set reserves and a Minswap V2 datum.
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

validator test_pool(owner: VerificationKeyHash, seed: OutputReference) {
  mint(action: PoolMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect fixture_pool.mint(owner, seed, action, policy, tx)
    expect Some(out) = list.at(tx.outputs, out_ix)
    let pool = checked_output(out, policy)
    and {
      pool.base_fee_a_numerator == 30,
      pool.base_fee_b_numerator == 30,
      pool.fee_sharing_numerator_opt == None,
      !pool.allow_dynamic_fee,
    }
  }

  spend(
    datum: Option<PoolDatum>,
    action: TestPoolSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    let own = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = own.address.payment_credential
    expect old == checked_output(own, policy)
    expect dict.is_empty(tokens(tx.mint, policy))
    let (out_ix, reserve_a, reserve_b) = when action is {
      Deposit { out_ix } -> {
        expect list.has(tx.extra_signatories, owner)
        expect Some(out) = list.at(tx.outputs, out_ix)
        let next = checked_output(out, policy)
        expect next.reserve_a > old.reserve_a && next.reserve_b > old.reserve_b
        (out_ix, next.reserve_a, next.reserve_b)
      }
      Swap { a_to_b, amount_in, min_out, out_ix } -> {
        expect amount_in > 0 && min_out >= 0
        let (reserve_in, reserve_out) = if a_to_b {
          (old.reserve_a, old.reserve_b)
        } else {
          (old.reserve_b, old.reserve_a)
        }
        let after_fee = amount_in * 9_970
        let amount_out = reserve_out * after_fee / (
          reserve_in * 10_000 + after_fee
        )
        expect amount_out > 0 && amount_out >= min_out
        if a_to_b {
          (out_ix, reserve_in + amount_in, reserve_out - amount_out)
        } else {
          (out_ix, reserve_out - amount_out, reserve_in + amount_in)
        }
      }
    }
    expect Some(out) = list.at(tx.outputs, out_ix)
    let next = checked_output(out, policy)
    reserve_a * reserve_b >= old.reserve_a * old.reserve_b && next == PoolDatum {
      ..old,
      reserve_a,
      reserve_b,
    }
  }

  else(_) {
    fail
  }
}

validator test_anchor(
  reporter: VerificationKeyHash,
  feed_policy: PolicyId,
  feed_name: AssetName,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
) {
  spend(
    _datum: Option<Data>,
    report: TestReport,
    _own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect list.has(tx.extra_signatories, reporter)
    let (lower, upper) = bounds(tx.validity_range)
    expect report.observed_at > 0 && report.observed_at <= lower
    expect upper <= report.observed_at + max_staleness_ms
    let reading = reader.read(
      tx,
      feed_policy,
      feed_name,
      window_ms,
      max_staleness_ms,
      warmup,
    )
    expect reader.anchor_ok(report.price, reading, 500)
    True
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

fn test_spend(
  action: TestPoolSpend,
  reserves: (Int, Int),
  signers: List<VerificationKeyHash>,
) {
  let old = example_pool()
  let (reserve_a, reserve_b) = reserves
  let next = PoolDatum { ..old, reserve_a, reserve_b }
  let own_ref = mock_output_reference(1)
  test_pool.spend(
    fixture_test_owner,
    mock_output_reference(0),
    Some(old),
    action,
    own_ref,
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: example_output(old) }],
      outputs: [example_output(next)],
      extra_signatories: signers,
    },
  )
}

test test_pool_swaps_charge_the_fee_in_both_directions() {
  and {
    test_spend(
      Swap {
        a_to_b: True,
        amount_in: 10_000_000,
        min_out: 4_156_244,
        out_ix: 0,
      },
      (60_000_000, 20_843_756),
      [],
    ),
    test_spend(
      Swap {
        a_to_b: False,
        amount_in: 5_000_000,
        min_out: 8_312_489,
        out_ix: 0,
      },
      (41_687_511, 30_000_000),
      [],
    ),
  }
}

test test_pool_rejects_uncharged_swap_fee() fail {
  test_spend(
    Swap { a_to_b: True, amount_in: 10_000_000, min_out: 4_156_244, out_ix: 0 },
    (60_000_000, 20_833_334),
    [],
  )
}

test test_pool_enforces_minimum_received() fail {
  test_spend(
    Swap { a_to_b: True, amount_in: 10_000_000, min_out: 4_156_245, out_ix: 0 },
    (60_000_000, 20_843_756),
    [],
  )
}

test test_pool_creator_can_deposit() {
  test_spend(
    Deposit { out_ix: 0 },
    (55_000_000, 30_000_000),
    [fixture_test_owner],
  )
}

test test_pool_rejects_a_deposit_from_another_signer() fail {
  test_spend(Deposit { out_ix: 0 }, (55_000_000, 30_000_000), [])
}
