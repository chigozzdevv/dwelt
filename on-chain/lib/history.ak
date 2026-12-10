use aiken/collection/list
use aiken/interval.{Finite}
use aiken/math.{max, min}
use cardano/transaction.{ValidityRange}
use schema.{Checkpoint, DweltParams, FeedDatum, PoolSource, max_confirmations}

pub fn bounds(range: ValidityRange) -> (Int, Int) {
  expect Finite(lower) = range.lower_bound.bound_type
  expect Finite(upper) = range.upper_bound.bound_type
  expect lower >= 0 && upper > lower
  (lower, upper)
}

pub fn initial(
  source: PoolSource,
  spot: Int,
  depth: Int,
  lower: Int,
  upper: Int,
) -> FeedDatum {
  FeedDatum {
    base: source.base,
    quote: source.quote,
    price: spot,
    last_obs: lower,
    last_obs_upper: upper,
    confirmations: 0,
    cumulative: 0,
    pending_price: spot,
    depth,
    checkpoints: [Checkpoint { time: lower, cumulative: 0 }],
  }
}

pub fn observe(
  old: FeedDatum,
  source: PoolSource,
  spot: Int,
  depth: Int,
  lower: Int,
  upper: Int,
  params: DweltParams,
) -> FeedDatum {
  let elapsed = lower - old.last_obs
  let period = params.min_gap_ms + params.max_width_ms
  let max_gap = 4 * max(period, params.checkpoint_every_ms)
  if elapsed > max_gap {
    initial(source, spot, depth, lower, upper)
  } else {
    let cumulative = old.cumulative + old.price * elapsed
    let low = min(old.pending_price, spot)
    let high = max(old.pending_price, spot)
    let target = max(low, min(high, old.price))
    let delta = params.max_move_bps_per_min * old.price * min(elapsed, period) / 600_000_000
    let price = max(1, max(old.price - delta, min(old.price + delta, target)))
    expect [most_recent, ..] = old.checkpoints
    let checkpoints = if lower - most_recent.time >= params.checkpoint_every_ms {
      [Checkpoint { time: lower, cumulative }, ..old.checkpoints]
    } else {
      old.checkpoints
    }

    FeedDatum {
      ..old,
      price,
      last_obs: lower,
      last_obs_upper: upper,
      confirmations: min(old.confirmations + 1, max_confirmations),
      cumulative,
      pending_price: spot,
      depth,
      checkpoints: list.take(checkpoints, params.max_checkpoints),
    }
  }
}
