use aiken/collection/list
use cardano/address.{Script}
use cardano/assets
use cardano/transaction.{InlineDatum, Transaction}
use schema.{Asset, PoolDatum, PoolSource, price_scale}

pub fn sample(tx: Transaction, index: Int, source: PoolSource) -> (Int, Int) {
  expect Some(input) = list.at(tx.reference_inputs, index)
  let output = input.output
  expect source.base != source.quote
  expect output.address.payment_credential == Script(source.pool_script_hash)
  expect
    assets.quantity_of(output.value, source.auth_policy, source.auth_name) == 1
  expect
    when source.lp_name is {
      Some(name) ->
        name != source.auth_name && assets.quantity_of(
          output.value,
          source.auth_policy,
          name,
        ) > 0
      None -> source.auth_policy == source.pool_script_hash
    }
  expect InlineDatum(data) = output.datum
  expect pool: PoolDatum = data
  expect pool.reserve_a > 0 && pool.reserve_b > 0
  expect reserve_covered(output.value, pool.asset_a, pool.reserve_a)
  expect reserve_covered(output.value, pool.asset_b, pool.reserve_b)
  let (base, quote) = if pool.asset_a == source.base {
    expect pool.asset_b == source.quote
    (pool.reserve_a, pool.reserve_b)
  } else {
    expect pool.asset_a == source.quote && pool.asset_b == source.base
    (pool.reserve_b, pool.reserve_a)
  }
  let price = quote * price_scale / base
  expect price > 0
  (price, quote)
}

fn reserve_covered(value: assets.Assets, asset: Asset, reserve: Int) -> Bool {
  assets.quantity_of(value, asset.policy_id, asset.asset_name) >= reserve
}
