use aiken/collection/list
use cardano/address
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use history.{bounds}
use schema.{Asset, FeedDatum, max_confirmations}

pub type Reading {
  price: Int,
  as_of: Int,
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
