use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_224}
use aiken/interval
use cardano/address.{
  Inline, Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{
  AssetName, PolicyId, add, from_asset, from_lovelace, has_nft_strict,
  lovelace_of, tokens, zero,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use contracts_library/settings/types.{SettingsDatum}
use helpers.{mock_output_reference as test_ref}
use history
use parameters
use reader.{read_price}
use schema.{
  Asset, Checkpoint, DweltParams, DweltSettings, FeedDatum, PoolDatum,
  PoolSource, ada, price_scale,
}
use source

pub type FeedMint {
  Register { seed: OutputReference, pool_ix: Int, out_ix: Int }
}

pub type FeedSpend {
  Observe { pool_ix: Int, out_ix: Int }
}

pub fn feed_name(seed: OutputReference) -> AssetName {
  blake2b_224(cbor.serialise(seed))
}

validator feed(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  source: PoolSource,
) {
  mint(action: FeedMint, policy: PolicyId, tx: Transaction) {
    let Register { seed, pool_ix, out_ix } = action
    let params = parameters.read_live(tx, settings_policy, settings_token_name)
    let (lower, upper) = history.bounds(tx.validity_range)
    expect upper - lower <= params.max_width_ms
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })

    let name = feed_name(seed)
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(name, 1)]
    let (spot, depth) = source.sample(tx, pool_ix, source)
    expect depth >= params.min_depth
    expect Some(output) = list.at(tx.outputs, out_ix)
    valid_state_output(
      output,
      policy,
      name,
      history.initial(source, spot, depth, lower, upper),
    )
  }

  spend(
    datum: Option<FeedDatum>,
    action: FeedSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    let Observe { pool_ix, out_ix } = action
    let own = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = own.address.payment_credential
    expect own.address == from_script(policy)
    expect [Pair(name, 1)] = dict.to_pairs(tokens(own.value, policy))
    expect has_nft_strict(own.value, policy, name)
    expect dict.is_empty(tokens(tx.mint, policy))
    expect old.base == source.base && old.quote == source.quote

    let params = parameters.read_live(tx, settings_policy, settings_token_name)
    let (lower, upper) = history.bounds(tx.validity_range)
    expect upper - lower <= params.max_width_ms
    expect lower >= old.last_obs_upper + params.min_gap_ms
    let (spot, depth) = source.sample(tx, pool_ix, source)
    expect depth >= params.min_depth

    expect Some(output) = list.at(tx.outputs, out_ix)
    let next = history.observe(old, source, spot, depth, lower, upper, params)
    lovelace_of(output.value) >= lovelace_of(own.value) && valid_state_output(
      output,
      policy,
      name,
      next,
    )
  }

  else(_) {
    fail
  }
}

fn valid_state_output(
  output: Output,
  policy: PolicyId,
  name: AssetName,
  datum: FeedDatum,
) -> Bool {
  and {
    output.address == from_script(policy),
    has_nft_strict(output.value, policy, name),
    lovelace_of(output.value) > 0,
    output.datum == InlineDatum(datum),
    output.reference_script == None,
  }
}

const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const pool_policy = #"22222222222222222222222222222222222222222222222222222222"

const test_feed_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const owner_key = #"44444444444444444444444444444444444444444444444444444444"

const settings_name = "settings"

const pool_source =
  PoolSource {
    pool_script_hash: pool_policy,
    auth_policy: pool_policy,
    auth_name: "MSP",
    lp_name: None,
    base: Asset { policy_id: pool_policy, asset_name: "tDWLT" },
    quote: ada,
  }

const params =
  DweltParams {
    paused: False,
    min_gap_ms: 1_000,
    max_width_ms: 500,
    max_move_bps_per_min: 5_000,
    min_depth: 20_000_000,
    checkpoint_every_ms: 500,
    max_checkpoints: 3,
    warmup: 1,
  }

fn settings_input(paused: Bool) -> Input {
  let current = DweltSettings { params: DweltParams { ..params, paused } }
  Input {
    output_reference: test_ref(0),
    output: Output {
      address: from_script(settings_policy),
      value: from_lovelace(2_000_000) |> add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn pool_input() -> Input {
  let pool = PoolDatum {
    pool_batching_stake_credential: Inline(VerificationKey(owner_key)),
    asset_a: ada,
    asset_b: pool_source.base,
    total_liquidity: 10,
    reserve_a: 50_000_000,
    reserve_b: 25_000_000,
    base_fee_a_numerator: 30,
    base_fee_b_numerator: 30,
    fee_sharing_numerator_opt: None,
    allow_dynamic_fee: False,
  }
  Input {
    output_reference: test_ref(1),
    output: Output {
      address: from_script(pool_policy),
      value: from_lovelace(pool.reserve_a)
        |> add(pool_policy, "MSP", 1)
        |> add(pool_policy, "tDWLT", pool.reserve_b),
      datum: InlineDatum(pool),
      reference_script: None,
    },
  }
}

fn sample_feed() -> FeedDatum {
  history.initial(pool_source, 2 * price_scale, 50_000_000, 1_000, 1_100)
}

fn feed_output(datum: FeedDatum) -> Output {
  Output {
    address: from_script(test_feed_policy),
    value: from_lovelace(2_000_000)
      |> add(test_feed_policy, feed_name(test_ref(2)), 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn register_tx(paused: Bool) -> Transaction {
  let seed = test_ref(2)
  let seed_input = Input {
    output_reference: seed,
    output: Output {
      address: from_verification_key(owner_key),
      value: from_lovelace(8_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
  Transaction {
    ..placeholder,
    inputs: [seed_input],
    reference_inputs: [settings_input(paused), pool_input()],
    outputs: [feed_output(sample_feed())],
    mint: from_asset(test_feed_policy, feed_name(seed), 1),
    validity_range: interval.between(1_000, 1_100),
  }
}

fn register_with(tx: Transaction) -> Bool {
  feed.mint(
    settings_policy,
    settings_name,
    pool_source,
    Register { seed: test_ref(2), pool_ix: 1, out_ix: 0 },
    test_feed_policy,
    tx,
  )
}

fn advance(datum: FeedDatum, lower: Int) -> FeedDatum {
  history.observe(
    datum,
    pool_source,
    2 * price_scale,
    50_000_000,
    lower,
    lower + 100,
    params,
  )
}

fn observe_at(lower: Int) -> Bool {
  let old = sample_feed()
  let own_ref = test_ref(3)
  let next = advance(old, lower)
  let tx = Transaction {
    ..placeholder,
    inputs: [Input { output_reference: own_ref, output: feed_output(old) }],
    reference_inputs: [settings_input(False), pool_input()],
    outputs: [feed_output(next)],
    mint: zero,
    validity_range: interval.between(lower, lower + 100),
  }
  feed.spend(
    settings_policy,
    settings_name,
    pool_source,
    Some(old),
    Observe { pool_ix: 1, out_ix: 0 },
    own_ref,
    tx,
  )
}

test register_creates_authenticated_feed() {
  register_with(register_tx(False))
}

test register_honors_pause() fail {
  register_with(register_tx(True))
}

test observation_respects_previous_upper_bound() {
  observe_at(2_100)
}

test observation_rejects_insufficient_time_between_ranges() fail {
  observe_at(2_099)
}

test long_gap_restarts_history_and_warmup() {
  let old = advance(sample_feed(), 2_100)
  let restarted = advance(old, 9_000)
  and {
    old.confirmations == 1,
    restarted.confirmations == 0,
    restarted.cumulative == 0,
    restarted.checkpoints == [Checkpoint { time: 9_000, cumulative: 0 }],
  }
}

fn read_sample(upper: Int) -> reader.Reading {
  let datum = advance(sample_feed(), 2_100)
  let tx = Transaction {
    ..placeholder,
    reference_inputs: [
      Input { output_reference: test_ref(3), output: feed_output(datum) },
    ],
    validity_range: interval.between(2_600, upper),
  }
  read_price(tx, test_feed_policy, feed_name(test_ref(2)), 1_200, 1_000, 1)
}

test reader_returns_actual_window_at_constant_price() {
  let reading = read_sample(2_700)
  and {
    reading.price == 2 * price_scale,
    reading.as_of == 2_100,
    reading.effective_window_ms == 1_600,
    reading.base == pool_source.base,
    reading.quote == ada,
  }
}

test reader_checks_freshness_through_upper_bound() fail {
  read_sample(3_101).price > 0
}
