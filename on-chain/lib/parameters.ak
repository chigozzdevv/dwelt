use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}
use schema.{DweltParams, DweltSettings, max_confirmations}

pub fn read_live(
  tx: Transaction,
  policy: PolicyId,
  name: AssetName,
) -> DweltParams {
  let settings = get_settings_datum(tx, policy, name)
  expect DweltSettings { params }: DweltSettings = settings.current
  expect and {
      !params.paused,
      params.min_gap_ms >= 1,
      params.min_gap_ms <= 3_600_000,
      params.max_width_ms >= 1,
      params.max_width_ms <= 3_600_000,
      params.max_move_bps_per_min >= 1,
      params.max_move_bps_per_min <= 10_000,
      params.min_depth >= 1,
      params.checkpoint_every_ms >= 1,
      params.checkpoint_every_ms <= 43_200_000,
      params.max_checkpoints >= 2,
      params.max_checkpoints <= max_confirmations,
      params.warmup >= 1,
      params.warmup <= max_confirmations,
    }
  params
}
