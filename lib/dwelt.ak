use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of}
use cardano/transaction.{InlineDatum, Transaction}

pub const scale = 1_000_000_000_000

pub type Asset {
  policy_id: PolicyId,
  asset_name: AssetName,
}

pub const ada = Asset { policy_id: "", asset_name: "" }

pub type Feed {
  policy: PolicyId,
  name: AssetName,
  base: Asset,
  quote: Asset,
  window_ms: Int,
  max_age_ms: Int,
  warmup: Int,
}

pub const preprod_tmin =
  Feed {
    policy: #"394ad4015adafaaa412b22faf700bdb98d902da5a3d2e7f5a07bbf0b",
    name: #"f9e524c1f215fd93408a393a6dab77096c1ee2cd4e5758b53e79640b",
    base: Asset {
      policy_id: #"e16c2dc8ae937e8d3790c7fd7168d7b994621ba14ca11415f39fed72",
      asset_name: #"4d494e",
    },
    quote: ada,
    window_ms: 1_800_000,
    max_age_ms: 360_000,
    warmup: 5,
  }

pub const preprod_tusdm =
  Feed {
    policy: #"7e6a1a18ef33438f81dfbf6acbbd0664844a811ff59679288e761192",
    name: #"d1eb024fb55be98ec94c8042ee86e0a078c827bc033a9ab33a7c6280",
    base: Asset {
      policy_id: #"11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214",
      asset_name: #"0014df10745553444d",
    },
    quote: ada,
    window_ms: 1_800_000,
    max_age_ms: 360_000,
    warmup: 5,
  }

pub const preprod_tmin_v2 =
  Feed {
    policy: #"283bc4940d1d8acd23d98e517605f29b073b2116bddd1c03a469fe25",
    name: #"5c085ad8f8e6c2bf73c9923d46043be4f3c0e52a541a9b7bbfc470b4",
    base: Asset {
      policy_id: #"e16c2dc8ae937e8d3790c7fd7168d7b994621ba14ca11415f39fed72",
      asset_name: #"4d494e",
    },
    quote: ada,
    window_ms: 1_800_000,
    max_age_ms: 360_000,
    warmup: 5,
  }

pub const preprod_tusdm_v2 =
  Feed {
    policy: #"506fb9ff23e6f35c25579c41afa554464bc284839d219b2f692e0304",
    name: #"46301bee8aecf2b9366dc2b967f0bb35a5958fedb82f6ddbeb35b4ab",
    base: Asset {
      policy_id: #"11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214",
      asset_name: #"0014df10745553444d",
    },
    quote: ada,
    window_ms: 1_800_000,
    max_age_ms: 360_000,
    warmup: 5,
  }

pub const preprod_usdcx_v2 =
  Feed {
    policy: #"151e990cb315e1c48171117d30cca59152ebc0b10c19973f976ed517",
    name: #"ef16bb30977aa76410a1c076db074809422c147e43a16616a7202593",
    base: Asset {
      policy_id: #"31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66",
      asset_name: #"5553444378",
    },
    quote: ada,
    window_ms: 1_800_000,
    max_age_ms: 360_000,
    warmup: 5,
  }

type Checkpoint {
  time: Int,
  cumulative: Int,
}

type FeedDatum {
  base: Asset,
  quote: Asset,
  price: Int,
  last_obs: Int,
  last_obs_upper: Int,
  confirmations: Int,
  cumulative: Int,
  pending_price: Int,
  depth: Int,
  checkpoints: List<Checkpoint>,
}

pub type Reading {
  twap: Int,
  confirmed: Int,
  depth: Int,
  as_of: Int,
  confirmations: Int,
  effective_window_ms: Int,
  base: Asset,
  quote: Asset,
}

/// Pin the feed in the consuming validator. Never accept its identity from a redeemer.
pub fn read(tx: Transaction, feed: Feed) -> Reading {
  expect feed.window_ms > 0 && feed.max_age_ms > 0
  expect feed.warmup > 0 && feed.warmup <= 36
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  expect lower >= 0 && upper > lower
  let address = address.from_script(feed.policy)
  expect [input] = list.filter(
    tx.reference_inputs,
    fn(input) {
      input.output.address == address && has_nft_strict(
        input.output.value,
        feed.policy,
        feed.name,
      )
    },
  )
  let output = input.output
  expect output.reference_script == None && lovelace_of(output.value) > 0
  expect InlineDatum(data) = output.datum
  expect state: FeedDatum = data
  expect state.base == feed.base && state.quote == feed.quote
  expect lower >= state.last_obs && upper - state.last_obs <= feed.max_age_ms
  expect
    state.confirmations >= feed.warmup && state.price > 0 && state.depth > 0
  expect Some(checkpoint) = list.find(
    state.checkpoints,
    fn(point) { point.time <= lower - feed.window_ms },
  )
  let duration = lower - checkpoint.time
  expect duration <= 2 * feed.window_ms
  let cumulative = state.cumulative + state.price * ( lower - state.last_obs )
  let twap = ( cumulative - checkpoint.cumulative ) / duration
  expect twap > 0
  Reading {
    twap,
    confirmed: state.price,
    depth: state.depth,
    as_of: state.last_obs,
    confirmations: state.confirmations,
    effective_window_ms: duration,
    base: state.base,
    quote: state.quote,
  }
}
