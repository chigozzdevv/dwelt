use aiken/crypto.{ScriptHash}
use cardano/address.{StakeCredential}
use cardano/assets.{AssetName, PolicyId}

pub const price_scale = 1_000_000_000_000

pub const max_confirmations = 36

pub type Asset {
  policy_id: PolicyId,
  asset_name: AssetName,
}

pub const ada = Asset { policy_id: "", asset_name: "" }

pub type PoolSource {
  pool_script_hash: ScriptHash,
  auth_policy: PolicyId,
  auth_name: AssetName,
  lp_name: Option<AssetName>,
  base: Asset,
  quote: Asset,
}

// Minswap V2's inline constructor fields. Spot prices use datum reserves;
// pool balances can also contain ADA deposits and accumulated fees.
pub type PoolDatum {
  pool_batching_stake_credential: StakeCredential,
  asset_a: Asset,
  asset_b: Asset,
  total_liquidity: Int,
  reserve_a: Int,
  reserve_b: Int,
  base_fee_a_numerator: Int,
  base_fee_b_numerator: Int,
  fee_sharing_numerator_opt: Option<Int>,
  allow_dynamic_fee: Bool,
}

pub type Checkpoint {
  time: Int,
  cumulative: Int,
}

pub type FeedDatum {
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

pub type DweltParams {
  paused: Bool,
  min_gap_ms: Int,
  max_width_ms: Int,
  max_move_bps_per_min: Int,
  min_depth: Int,
  checkpoint_every_ms: Int,
  max_checkpoints: Int,
  warmup: Int,
}

pub type DweltSettings {
  params: DweltParams,
}
