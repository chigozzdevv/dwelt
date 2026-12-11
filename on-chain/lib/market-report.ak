use aiken/collection/list
use aiken/math.{max, min}
use aiken/primitive/bytearray
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use history.{bounds}
use spot.{is_report_output, read_report}

pub const price_scale = 1_000_000_000_000

pub const ada_max_age_ms = 120_000

pub const marker = "MP"

const window_ms = 900_000

pub type PoolIdentity {
  script: PolicyId,
  policy: PolicyId,
  name: AssetName,
}

/// The market variant fixes the published pair and both assets' six-decimal
/// precision. USDCx/USD additionally pins the existing Preprod AD policy.
pub type MarketPair {
  UsdcxUsd { pool: PoolIdentity, ada_policy: PolicyId }
  NightAda { pool: PoolIdentity }
}

pub type PoolPoint {
  out_ref: OutputReference,
  observed_at: Int,
  base_reserve: Int,
  quote_reserve: Int,
}

/// A signed attestation about Cardano Mainnet. Mainnet UTxOs cannot appear as
/// Preprod reference inputs. These points identify the source for replay.
pub type PoolEvidence {
  identity: PoolIdentity,
  price: Int,
  observed_at: Int,
  window_start: Int,
  window_end: Int,
  points: List<PoolPoint>,
}

pub type AdaEvidence {
  out_ref: OutputReference,
  micro_usd: Int,
  observed_at: Int,
  expires_at: Int,
}

pub type MarketReport {
  price: Int,
  observed_at: Int,
  expires_at: Int,
  pool: PoolEvidence,
  ada: Option<AdaEvidence>,
}

pub fn timely(
  tx: Transaction,
  report: MarketReport,
  market: MarketPair,
  max_pool_age_ms: Int,
) -> Bool {
  let (lower, upper) = bounds(tx.validity_range)
  let MarketReport { price, observed_at, expires_at, pool, ada } = report
  let pool_expiry = pool.observed_at + max_pool_age_ms
  expect max_pool_age_ms > 0
  expect price > 0 && pool.price > 0 && pool.observed_at > 0
  expect observed_at <= lower && upper <= expires_at
  expect
    pool.window_start > 0 && pool.window_end - pool.window_start == window_ms
  expect pool.observed_at == pool.window_end && pool.window_end <= lower
  expect [initial, ..rest] = pool.points
  expect list.length(pool.points) <= 48
  expect initial.observed_at > 0 && initial.observed_at <= pool.window_start
  expect
    integrate(initial, rest, pool.window_start, pool.window_end, 0, 0, 0) / window_ms == pool.price
  when market is {
    NightAda { pool: expected } -> and {
        same_pool(pool.identity, expected),
        ada == None,
        observed_at == pool.observed_at,
        expires_at == pool_expiry,
        price == pool.price,
      }
    UsdcxUsd { pool: expected, ada_policy } -> {
      expect same_pool(pool.identity, expected)
      expect bytearray.length(ada_policy) == 28
      expect Some(ada) = ada
      expect [input] = list.filter(
        tx.reference_inputs,
        fn(candidate) { is_report_output(candidate.output, ada_policy) },
      )
      expect input.output_reference == ada.out_ref
      let spot = read_report(input.output)
      let ada_expiry = min(spot.expires_at, spot.observed_at + ada_max_age_ms)
      and {
        ada.micro_usd == spot.micro_usd,
        ada.observed_at == spot.observed_at,
        ada.expires_at == ada_expiry,
        observed_at == max(pool.observed_at, spot.observed_at),
        expires_at == min(pool_expiry, ada_expiry),
        price == spot.micro_usd * 1_000_000 * price_scale / pool.price,
      }
    }
  }
}

fn integrate(
  current: PoolPoint,
  rest: List<PoolPoint>,
  start: Int,
  end: Int,
  accumulated: Int,
  changes: Int,
  last_change: Int,
) -> Int {
  expect current.base_reserve > 0 && current.quote_reserve > 0
  when rest is {
    [] -> {
      expect current.observed_at == end && changes >= 2
      accumulated
    }
    [next, ..later] -> {
      expect next.observed_at >= current.observed_at && next.observed_at <= end
      expect next.observed_at - current.observed_at <= window_ms
      let elapsed = max(0, next.observed_at - max(start, current.observed_at))
      let spot = current.quote_reserve * price_scale / current.base_reserve
      let changed = next.observed_at > max(start, last_change) && (
        next.base_reserve != current.base_reserve || next.quote_reserve != current.quote_reserve
      )
      integrate(
        next,
        later,
        start,
        end,
        accumulated + spot * elapsed,
        if changed {
          changes + 1
        } else {
          changes
        },
        if changed {
          next.observed_at
        } else {
          last_change
        },
      )
    }
  }
}

fn same_pool(actual: PoolIdentity, expected: PoolIdentity) -> Bool {
  and {
    bytearray.length(expected.script) == 28,
    bytearray.length(expected.policy) == 28,
    bytearray.length(expected.name) > 0,
    bytearray.length(expected.name) <= 32,
    actual == expected,
  }
}

pub fn advances(previous: MarketReport, next: MarketReport) -> Bool {
  let old_pool = previous.pool.observed_at
  let new_pool = next.pool.observed_at
  expect new_pool >= old_pool
  when (previous.ada, next.ada) is {
    (None, None) -> new_pool > old_pool
    (Some(old), Some(new)) ->
      new.observed_at >= old.observed_at && (
        new_pool > old_pool || new.observed_at > old.observed_at
      )
    _ -> False
  }
}
