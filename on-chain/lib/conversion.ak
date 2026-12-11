use aiken/builtin
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use history.{bounds}
use schema.{Asset, ada}
use tracking.{find_state, read_price}

pub const micros = 1_000_000

pub type DollarMarket {
  pool_feed_policy: PolicyId,
  pool_feed_name: AssetName,
  stable_policy: PolicyId,
  stable_name: AssetName,
  fx_script_hash: ScriptHash,
  fx_policy: PolicyId,
  fx_name: AssetName,
  twap_window_ms: Int,
  pool_max_staleness_ms: Int,
  pool_warmup: Int,
  fx_max_staleness_ms: Int,
  max_leverage: Int,
  maintenance_bps: Int,
  outage_ms: Int,
}

pub type FxQuote {
  micro_usd: Int,
  observed_at: Int,
  expires_at: Int,
}

pub fn mark(tx: Transaction, market: DollarMarket) -> Int {
  let (lower, upper) = bounds(tx.validity_range)
  let stable = Asset {
    policy_id: market.stable_policy,
    asset_name: market.stable_name,
  }
  expect stable.policy_id != #""
  let pool = read_price(
    tx,
    market.pool_feed_policy,
    market.pool_feed_name,
    market.twap_window_ms,
    market.pool_max_staleness_ms,
    market.pool_warmup,
  )
  expect pool.base == ada && pool.quote == stable

  expect Some(data) = oracle_datum(
    tx,
    market.fx_script_hash,
    market.fx_policy,
    market.fx_name,
  )
  let fx = decode_fx(data)
  expect market.fx_max_staleness_ms > 0
  expect fx.observed_at <= lower && upper <= fx.expires_at
  expect upper - fx.observed_at <= market.fx_max_staleness_ms
  let usd = pool.price * fx.micro_usd / micros
  expect usd > 0
  usd
}

pub fn valid_outage_delay(market: DollarMarket) -> Bool {
  and {
    market.outage_ms > 0,
    market.outage_ms > market.pool_max_staleness_ms,
    market.outage_ms > market.fx_max_staleness_ms,
  }
}

pub fn confirmed_outage(tx: Transaction, market: DollarMarket) -> Bool {
  expect valid_outage_delay(market)
  let (lower, _) = bounds(tx.validity_range)
  let cutoff = lower - market.outage_ms
  pool_stopped(tx, market, cutoff) || fx_stopped(tx, market, cutoff)
}

fn pool_stopped(tx: Transaction, market: DollarMarket, cutoff: Int) -> Bool {
  when find_state(tx, market.pool_feed_policy, market.pool_feed_name) is {
    None -> False
    Some(tracked) ->
      tracked.feed.last_obs_upper <= cutoff || tracked.changed_after > 0 && tracked.changed_after <= cutoff
  }
}

fn fx_stopped(tx: Transaction, market: DollarMarket, cutoff: Int) -> Bool {
  when
    oracle_datum(tx, market.fx_script_hash, market.fx_policy, market.fx_name)
  is {
    None -> False
    Some(data) -> decode_fx(data).expires_at <= cutoff
  }
}

/// Read one exact enterprise script address and one configured singleton asset.
/// The minting policy must enforce uniqueness across the UTxO set.
fn oracle_datum(
  tx: Transaction,
  script_hash: ScriptHash,
  policy: PolicyId,
  name: AssetName,
) -> Option<Data> {
  expect policy != #""
  let address = from_script(script_hash)
  when
    list.filter(
      tx.reference_inputs,
      fn(input) {
        input.output.address == address && has_nft_strict(
          input.output.value,
          policy,
          name,
        )
      },
    )
  is {
    [] -> None
    [input] -> {
      expect InlineDatum(data) = input.output.datum
      Some(data)
    }
    _ -> fail
  }
}

/// Charli3's single generic price datum has an outer constructor 0, an inner
/// constructor 2, and a map with integer keys for price and timestamps.
pub fn decode_fx(data: Data) -> FxQuote {
  expect Pair(0, [inner]) = builtin.un_constr_data(data)
  expect Pair(2, [encoded_map]) = builtin.un_constr_data(inner)
  let fields = builtin.un_map_data(encoded_map)
  expect Some(micro_usd) = optional_int(fields, 0)
  expect Some(observed_at) = optional_int(fields, 1)
  expect Some(expires_at) = optional_int(fields, 2)
  expect micro_usd > 0 && observed_at >= 0 && expires_at > observed_at
  when optional_int(fields, 3) is {
    None -> FxQuote { micro_usd, observed_at, expires_at }
    Some(precision) -> {
      expect precision == 6
      FxQuote { micro_usd, observed_at, expires_at }
    }
  }
}

fn optional_int(fields: Pairs<Data, Data>, key: Int) -> Option<Int> {
  let encoded_key = builtin.i_data(key)
  when list.filter(fields, fn(field) { field.1st == encoded_key }) is {
    [] -> None
    [Pair(_, value)] -> Some(builtin.un_i_data(value))
    _ -> fail
  }
}

pub fn fx_datum(quote: FxQuote) -> Data {
  let fields = builtin.map_data(
    [
      Pair(builtin.i_data(0), builtin.i_data(quote.micro_usd)),
      Pair(builtin.i_data(1), builtin.i_data(quote.observed_at)),
      Pair(builtin.i_data(2), builtin.i_data(quote.expires_at)),
    ],
  )
  builtin.constr_data(0, [builtin.constr_data(2, [fields])])
}
