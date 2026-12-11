use aiken/collection/list
use aiken/math.{abs, sqrt}
use cardano/address
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of}
use cardano/transaction.{InlineDatum, Transaction}
use helpers.{test_words}
use history.{bounds}
use schema.{Asset, FeedDatum, max_confirmations}

pub type Reading {
  price: Int,
  as_of: Int,
  effective_window_ms: Int,
  base: Asset,
  quote: Asset,
}

pub type FeedReading {
  twap: Int,
  confirmed: Int,
  depth: Int,
  as_of: Int,
  confirmations: Int,
  effective_window_ms: Int,
  base: Asset,
  quote: Asset,
}

/// Read a pinned feed NFT without spending its state. Within the allowed
/// checkpoint error the price is the average over the returned duration.
pub fn read_price(
  tx: Transaction,
  feed_policy: PolicyId,
  feed_name: AssetName,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
) -> Reading {
  expect window_ms > 0 && max_staleness_ms > 0
  expect warmup > 0 && warmup <= max_confirmations
  let (lower, upper) = bounds(tx.validity_range)
  let feed_address = address.from_script(feed_policy)
  expect Some(input) = list.find(
    tx.reference_inputs,
    fn(input) {
      input.output.address == feed_address && has_nft_strict(
        input.output.value,
        feed_policy,
        feed_name,
      )
    },
  )
  expect InlineDatum(data) = input.output.datum
  expect feed: FeedDatum = data
  expect lower >= feed.last_obs && upper - feed.last_obs <= max_staleness_ms
  expect feed.confirmations >= warmup
  expect Some(checkpoint) = list.find(
    feed.checkpoints,
    fn(checkpoint) { checkpoint.time <= lower - window_ms },
  )
  let duration = lower - checkpoint.time
  expect duration <= 2 * window_ms
  let cumulative = feed.cumulative + feed.price * ( lower - feed.last_obs )
  let price = ( cumulative - checkpoint.cumulative ) / duration
  expect price > 0
  Reading {
    price,
    as_of: feed.last_obs,
    effective_window_ms: duration,
    base: feed.base,
    quote: feed.quote,
  }
}

/// Read the exact pinned feed through the consumer's full validity interval.
/// Checkpoint granularity is made explicit by returning the effective window.
pub fn read(
  tx: Transaction,
  feed_policy: PolicyId,
  feed_name: AssetName,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
) -> FeedReading {
  expect window_ms > 0 && max_staleness_ms > 0
  expect warmup > 0 && warmup <= max_confirmations
  let (lower, upper) = bounds(tx.validity_range)
  let feed_address = address.from_script(feed_policy)
  expect [input] = list.filter(
    tx.reference_inputs,
    fn(input) {
      input.output.address == feed_address && has_nft_strict(
        input.output.value,
        feed_policy,
        feed_name,
      )
    },
  )
  let output = input.output
  expect output.reference_script == None && lovelace_of(output.value) > 0
  expect InlineDatum(data) = output.datum
  expect feed: FeedDatum = data
  expect lower >= feed.last_obs && upper - feed.last_obs <= max_staleness_ms
  expect feed.confirmations >= warmup && feed.price > 0 && feed.depth > 0
  expect Some(checkpoint) = list.find(
    feed.checkpoints,
    fn(checkpoint) { checkpoint.time <= lower - window_ms },
  )
  let duration = lower - checkpoint.time
  expect duration <= 2 * window_ms
  let cumulative = feed.cumulative + feed.price * ( lower - feed.last_obs )
  let twap = ( cumulative - checkpoint.cumulative ) / duration
  expect twap > 0
  FeedReading {
    twap,
    confirmed: feed.price,
    depth: feed.depth,
    as_of: feed.last_obs,
    confirmations: feed.confirmations,
    effective_window_ms: duration,
    base: feed.base,
    quote: feed.quote,
  }
}

/// Check the deviation from Dwelt's TWAP in basis points, inclusive.
/// Consumers authenticate their reporter before calling this comparison.
pub fn anchor_ok(reported: Int, reading: FeedReading, max_dev_bps: Int) -> Bool {
  and {
    reported > 0,
    reading.twap > 0,
    max_dev_bps >= 0 && max_dev_bps <= 10_000,
    10_000 * abs(reported - reading.twap) <= max_dev_bps * reading.twap,
  }
}

/// Conservative constant-product loss in atomic quote units for one
/// arbitrage round, provided arbitrage returns reserves to their fair ratio.
/// Pool fees are excluded.
pub fn cost_to_move(depth: Int, d_bps: Int) -> Int {
  expect depth >= 0 && d_bps >= 0 && d_bps <= 10_000
  depth * d_bps * d_bps * ( 10_000 - d_bps ) / 4_000_000_000_000
}

fn modeled_loss(depth: Int, factor_bps: Int) -> Int {
  let precision = 1_000_000_000_000_000_000
  let square = factor_bps * precision * precision / 10_000
  expect Some(floor_root) = sqrt(square)
  // Round sqrt(k) toward one so the reference itself rounds down for both
  // directions. This makes the comparison at least as strict as exact loss.
  let root = if factor_bps < 10_000 && floor_root * floor_root < square {
    floor_root + 1
  } else {
    floor_root
  }
  let delta = root - precision
  depth * delta * delta / ( precision * root )
}

test conservative_cost_does_not_exceed_modeled_loss_in_either_direction() {
  let depth = 500_000_000_000
  list.all(
    [1, 100, 250, 500, 1000, 1500, 2000, 4000, 6000, 8000, 9900, 9999],
    fn(bps) {
      let cost = cost_to_move(depth, bps)
      cost <= modeled_loss(depth, 10_000 + bps) && cost <= modeled_loss(
        depth,
        10_000 - bps,
      )
    },
  )
}

test cost_rounds_down_and_uses_atomic_quote_units() {
  and {
    cost_to_move(500_000_000_000, 1000) == 1_125_000_000,
    cost_to_move(500_000_000_000, 2000) == 4_000_000_000,
    cost_to_move(999, 1) == 0,
    cost_to_move(500_000_000_000, 0) == 0,
  }
}

test cost_bound_holds_for_varied_depths_and_both_directions(
  (depth_sample, atomic_sample, move_sample) via test_words,
) {
  let depth = depth_sample * 1_000_000_000 + atomic_sample
  let bps = 1 + move_sample % 9_999
  let estimate = cost_to_move(depth, bps)
  and {
    estimate >= 0,
    estimate <= modeled_loss(depth, 10_000 + bps),
    estimate <= modeled_loss(depth, 10_000 - bps),
  }
}
