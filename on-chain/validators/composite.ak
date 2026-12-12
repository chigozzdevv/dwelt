use aggregation.{Rules}
use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_224}
use aiken/primitive/bytearray
use cardano/address.{Script, from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of, tokens}
use cardano/transaction.{
  InlineDatum, Input, OutputReference, Transaction, resolve_input,
}
use history
use parameters
use reserves.{Snapshot}
use schema.{FeedDatum}

type Activity {
  min_depth: Int,
  samples: List<Snapshot>,
}

pub type Registration {
  Register {
    seed: OutputReference,
    indexes: List<Int>,
    price_ix: Int,
    activity_ix: Int,
  }
}

pub type Update {
  Observe { indexes: List<Int>, price_ix: Int, activity_ix: Int }
}

fn sibling(tx: Transaction, policy: PolicyId, name: AssetName) -> Input {
  expect Some(input) = list.find(
    tx.inputs,
    fn(i) {
      i.output.address == from_script(policy) && has_nft_strict(
        i.output.value,
        policy,
        name,
      )
    },
  )
  input
}

fn valid_output(
  tx: Transaction,
  ix: Int,
  policy: PolicyId,
  name: AssetName,
  minimum: Int,
  data: Data,
) -> Bool {
  expect Some(output) = list.at(tx.outputs, ix)
  and {
    output.address == from_script(policy),
    has_nft_strict(output.value, policy, name),
    lovelace_of(output.value) >= minimum,
    output.datum == InlineDatum(data),
    output.reference_script == None,
  }
}

validator composite(
  settings_policy: PolicyId,
  settings_name: AssetName,
  rules: Rules,
) {
  mint(action: Registration, policy: PolicyId, tx: Transaction) {
    let Register { seed, indexes, price_ix, activity_ix } = action
    expect aggregation.valid(rules)
    expect [first, ..] = rules.pools
    expect list.any(tx.inputs, fn(i) { i.output_reference == seed })
    let name = blake2b_224(cbor.serialise(seed))
    let activity = bytearray.concat(name, #"01")
    expect
      dict.to_pairs(tokens(tx.mint, policy)) == [
        Pair(name, 1), Pair(activity, 1),
      ]
    let params = parameters.read_live(tx, settings_policy, settings_name)
    let (lower, upper) = history.bounds(tx.validity_range)
    expect upper - lower <= params.max_width_ms
    let samples = aggregation.sample(tx, rules, indexes, lower)
    let feed = history.initial(first.pool, 0, 0, lower, upper)
    valid_output(tx, price_ix, policy, name, 1, feed) && valid_output(
      tx,
      activity_ix,
      policy,
      activity,
      1,
      Activity { min_depth: params.min_depth, samples },
    )
  }

  spend(
    datum: Option<Data>,
    action: Update,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = own.address.payment_credential
    expect own.address == from_script(policy)
    expect [Pair(name, 1)] = dict.to_pairs(tokens(own.value, policy))
    expect dict.is_empty(tokens(tx.mint, policy))
    if bytearray.length(name) == 29 {
      let price = sibling(tx, policy, bytearray.take(name, 28))
      price.output_reference.transaction_id == own_ref.transaction_id
    } else {
      let Observe { indexes, price_ix, activity_ix } = action
      let activity = bytearray.concat(name, #"01")
      let paired = sibling(tx, policy, activity)
      expect paired.output_reference.transaction_id == own_ref.transaction_id
      expect InlineDatum(raw) = paired.output.datum
      expect before: Activity = raw
      expect Some(previous) = datum
      expect old: FeedDatum = previous
      let params = parameters.read_live(tx, settings_policy, settings_name)
      let (lower, upper) = history.bounds(tx.validity_range)
      expect
        upper - lower <= params.max_width_ms && lower >= old.last_obs_upper + params.min_gap_ms
      let samples = aggregation.sample(tx, rules, indexes, lower)
      let (next, states) = aggregation.advance(
        rules,
        params,
        old,
        before.samples,
        samples,
        lower,
        upper,
      )
      valid_output(tx, price_ix, policy, name, lovelace_of(own.value), next) && valid_output(
        tx,
        activity_ix,
        policy,
        activity,
        lovelace_of(paired.output.value),
        Activity { min_depth: params.min_depth, samples: states },
      )
    }
  }

  else(_) {
    fail
  }
}
