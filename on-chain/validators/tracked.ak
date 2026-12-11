use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_224}
use cardano/address.{Script, from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of, tokens}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, resolve_input,
}
use history
use parameters
use schema.{PoolSource, ada}
use source
use tracking.{TrackedDatum}

pub type Register {
  Register { seed: OutputReference, pool_ix: Int, out_ix: Int }
}

pub type Observe {
  Observe { pool_ix: Int, out_ix: Int }
}

fn output_matches(
  out: Output,
  policy: PolicyId,
  name: AssetName,
  state: TrackedDatum,
) -> Bool {
  and {
    out.address == from_script(policy),
    has_nft_strict(out.value, policy, name),
    lovelace_of(out.value) > 0,
    out.datum == InlineDatum(state),
    out.reference_script == None,
  }
}

validator tracked(
  settings_policy: PolicyId,
  settings_name: AssetName,
  pool: PoolSource,
) {
  mint(action: Register, policy: PolicyId, tx: Transaction) {
    let Register { seed, pool_ix, out_ix } = action
    expect pool.base == ada && pool.quote != ada
    let params = parameters.read_live(tx, settings_policy, settings_name)
    let (lower, upper) = history.bounds(tx.validity_range)
    expect upper - lower <= params.max_width_ms
    expect list.any(tx.inputs, fn(i) { i.output_reference == seed })
    let name = blake2b_224(cbor.serialise(seed))
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(name, 1)]
    let (spot, depth) = source.sample(tx, pool_ix, pool)
    expect depth >= params.min_depth
    expect Some(input) = list.at(tx.reference_inputs, pool_ix)
    expect Some(out) = list.at(tx.outputs, out_ix)
    output_matches(
      out,
      policy,
      name,
      TrackedDatum {
        feed: history.initial(pool, spot, depth, lower, upper),
        pool_ref: input.output_reference,
        changed_after: 0,
      },
    )
  }

  spend(
    datum: Option<TrackedDatum>,
    action: Observe,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    let Observe { pool_ix, out_ix } = action
    let own = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = own.address.payment_credential
    expect own.address == from_script(policy)
    expect [Pair(name, 1)] = dict.to_pairs(tokens(own.value, policy))
    expect has_nft_strict(own.value, policy, name)
    expect dict.is_empty(tokens(tx.mint, policy))
    expect old.feed.base == pool.base && old.feed.quote == pool.quote
    let params = parameters.read_live(tx, settings_policy, settings_name)
    let (lower, upper) = history.bounds(tx.validity_range)
    expect
      upper - lower <= params.max_width_ms && lower >= old.feed.last_obs_upper + params.min_gap_ms
    let (spot, depth) = source.sample(tx, pool_ix, pool)
    expect depth >= params.min_depth
    expect Some(input) = list.at(tx.reference_inputs, pool_ix)
    expect Some(out) = list.at(tx.outputs, out_ix)
    let next = TrackedDatum {
      feed: history.observe(old.feed, pool, spot, depth, lower, upper, params),
      pool_ref: input.output_reference,
      changed_after: tracking.change_bound(
        old,
        input.output_reference,
        spot,
        depth,
      ),
    }
    lovelace_of(out.value) >= lovelace_of(own.value) && output_matches(
      out,
      policy,
      name,
      next,
    )
  }

  else(_) {
    fail
  }
}
