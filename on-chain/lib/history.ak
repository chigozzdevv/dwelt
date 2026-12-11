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

pub fn observe_feed(
  old: FeedDatum,
  source: PoolSource,
  spot: Int,
  depth: Int,
  lower: Int,
  upper: Int,
  params: DweltParams,
) -> FeedDatum {
  let elapsed = lower - old.last_obs
  let max_gap = 4 * max(
    params.min_gap_ms + params.max_width_ms,
    params.checkpoint_every_ms,
  )
  if elapsed > max_gap {
    // A resumed keeper must build new history before the feed is used again.
    initial(source, spot, depth, lower, upper)
  } else {
    let cumulative = old.cumulative + old.price * elapsed
    let target = median(old.price, old.pending_price, spot)
    // The initializer supplies both the price and the first pending sample.
    // A second subsequent sample is needed to remove that double weight.
    let warmup = max(2, params.warmup)
    let warming = old.confirmations < warmup
    let confirmations = min(old.confirmations + 1, max_confirmations)
    let price = if warming {
      target
    } else {
      clamp_move(old.price, target, params.max_move_bps_per_min, elapsed)
    }
    let checkpoint = Checkpoint { time: lower, cumulative }
    let checkpoints = if confirmations < warmup {
      []
    } else if warming {
      // Start the consumable window at the first warmed price; its cumulative
      // offset subtracts the entire warm-up interval from all future readings.
      [checkpoint]
    } else {
      when old.checkpoints is {
        [] -> [checkpoint]
        [latest, ..] ->
          if lower - latest.time >= params.checkpoint_every_ms {
            [checkpoint, ..old.checkpoints]
          } else {
            old.checkpoints
          }
      }
    }
    FeedDatum {
      ..old,
      price,
      last_obs: lower,
      last_obs_upper: upper,
      confirmations,
      cumulative,
      pending_price: spot,
      depth,
      checkpoints: list.take(checkpoints, params.max_checkpoints),
    }
  }
}

fn median(confirmed: Int, pending: Int, sample: Int) -> Int {
  max(min(pending, sample), min(max(pending, sample), confirmed))
}

fn clamp_move(old: Int, target: Int, bps_per_min: Int, elapsed: Int) -> Int {
  let delta = old * bps_per_min * elapsed / 600_000_000
  max(1, max(old - delta, min(old + delta, target)))
}
