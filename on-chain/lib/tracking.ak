use aiken/collection/list
use cardano/address
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use helpers.{mock_output_reference}
use history.{bounds}
use reader.{Reading}
use schema.{FeedDatum, ada, max_confirmations}

pub type TrackedDatum {
  feed: FeedDatum,
  pool_ref: OutputReference,
  changed_after: Int,
}

pub fn change_bound(
  old: TrackedDatum,
  ref: OutputReference,
  spot: Int,
  depth: Int,
) -> Int {
  if ref != old.pool_ref && (
    spot != old.feed.pending_price || depth != old.feed.depth
  ) {
    // The old reserves were still unspent at the previous observation.
    old.feed.last_obs
  } else {
    old.changed_after
  }
}

pub fn find_state(
  tx: Transaction,
  policy: PolicyId,
  name: AssetName,
) -> Option<TrackedDatum> {
  let addr = address.from_script(policy)
  when
    list.find(
      tx.reference_inputs,
      fn(input) {
        input.output.address == addr && has_nft_strict(
          input.output.value,
          policy,
          name,
        )
      },
    )
  is {
    None -> None
    Some(input) -> {
      expect InlineDatum(raw) = input.output.datum
      expect tracked: TrackedDatum = raw
      Some(tracked)
    }
  }
}

pub fn state(tx: Transaction, policy: PolicyId, name: AssetName) -> TrackedDatum {
  expect Some(tracked) = find_state(tx, policy, name)
  tracked
}

pub fn read_price(
  tx: Transaction,
  policy: PolicyId,
  name: AssetName,
  window_ms: Int,
  max_age: Int,
  warmup: Int,
) -> Reading {
  let tracked = state(tx, policy, name)
  let (lower, upper) = bounds(tx.validity_range)
  expect tracked.changed_after > 0 && upper - tracked.changed_after <= max_age
  let feed = tracked.feed
  expect
    window_ms > 0 && max_age > 0 && warmup > 0 && warmup <= max_confirmations
  expect
    lower >= feed.last_obs && upper - feed.last_obs <= max_age && feed.confirmations >= warmup
  expect Some(point) = list.find(
    feed.checkpoints,
    fn(point) { point.time <= lower - window_ms },
  )
  let duration = lower - point.time
  expect duration <= 2 * window_ms
  let price = (
    feed.cumulative + feed.price * ( lower - feed.last_obs ) - point.cumulative
  ) / duration
  expect price > 0
  Reading {
    price,
    as_of: feed.last_obs,
    effective_window_ms: duration,
    base: feed.base,
    quote: feed.quote,
  }
}

test reserve_change_needs_two_distinct_pool_states() {
  let original = mock_output_reference(0)
  let next = mock_output_reference(1)
  let old = TrackedDatum {
    feed: FeedDatum {
      base: ada,
      quote: ada,
      price: 99,
      last_obs: 30,
      last_obs_upper: 32,
      confirmations: 0,
      cumulative: 0,
      pending_price: 100,
      depth: 200,
      checkpoints: [],
    },
    pool_ref: original,
    changed_after: 12,
  }
  and {
    change_bound(old, original, 100, 200) == 12,
    change_bound(old, next, 100, 200) == 12,
    change_bound(old, next, 105, 200) == 30,
    change_bound(old, next, 100, 205) == 30,
  }
}
