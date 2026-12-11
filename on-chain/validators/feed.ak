use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_224}
use aiken/interval
use aiken/math.{abs}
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
use helpers.{mock_output_reference as test_ref, test_words}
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

validator native(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  source: PoolSource,
) {
  mint(action: FeedMint, policy: PolicyId, tx: Transaction) {
    feed.mint(settings_policy, settings_token_name, source, action, policy, tx)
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
    expect
      list.count(tx.inputs, fn(input) { input.output.address == own.address }) == 1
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
    let next = history.observe_feed(
      old,
      source,
      spot,
      depth,
      lower,
      upper,
      params,
    )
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
  settings_with_params(DweltParams { ..params, paused })
}

fn settings_with_params(settings: DweltParams) -> Input {
  let current = DweltSettings { params: settings }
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

fn native_read(
  datum: FeedDatum,
  window: Int,
  warmup: Int,
  upper: Int,
) -> reader.FeedReading {
  native_read_output(feed_output(datum), window, warmup, 3_600, upper)
}

fn native_read_output(
  state: Output,
  window: Int,
  warmup: Int,
  lower: Int,
  upper: Int,
) -> reader.FeedReading {
  let tx = Transaction {
    ..placeholder,
    reference_inputs: [Input { output_reference: test_ref(3), output: state }],
    validity_range: interval.between(lower, upper),
  }
  reader.read(
    tx,
    test_feed_policy,
    feed_name(test_ref(2)),
    window,
    1000,
    warmup,
  )
}

fn native_step(old: FeedDatum, sample: Int, at: Int, rules: DweltParams) {
  history.observe_feed(
    old,
    pool_source,
    sample,
    50_000_000,
    at,
    at + 100,
    rules,
  )
}

fn native_update_tx(old: FeedDatum, lower: Int) -> Transaction {
  let next = native_step(old, 2 * price_scale, lower, params)
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: test_ref(3), output: feed_output(old) }],
    reference_inputs: [settings_input(False), pool_input()],
    outputs: [feed_output(next)],
    validity_range: interval.between(lower, lower + 100),
  }
}

fn validate_native(tx: Transaction, old: FeedDatum) -> Bool {
  native.spend(
    settings_policy,
    settings_name,
    pool_source,
    Some(old),
    Observe { pool_ix: 1, out_ix: 0 },
    test_ref(3),
    tx,
  )
}

test native_registration_and_permissionless_observation() {
  and {
    native.mint(
      settings_policy,
      settings_name,
      pool_source,
      Register { seed: test_ref(2), pool_ix: 1, out_ix: 0 },
      test_feed_policy,
      register_tx(False),
    ),
    validate_native(native_update_tx(sample_feed(), 2_100), sample_feed()),
  }
}

test native_observation_stops_when_settings_are_paused() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  validate_native(
    Transaction { ..tx, reference_inputs: [settings_input(True), pool_input()] },
    old,
  )
}

test native_observation_requires_the_configured_minimum_quote_depth() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  let settings = settings_with_params(
    DweltParams { ..params, min_depth: 50_000_001 },
  )
  validate_native(
    Transaction { ..tx, reference_inputs: [settings, pool_input()] },
    old,
  )
}

test native_observation_requires_exactly_one_feed_input() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  let state = feed_output(old)
  let other = Input {
    output_reference: test_ref(4),
    output: Output {
      ..state,
      value: from_lovelace(2_000_000)
        |> add(test_feed_policy, feed_name(test_ref(5)), 1),
    },
  }
  validate_native(Transaction { ..tx, inputs: [other, ..tx.inputs] }, old)
}

test native_observation_preserves_the_feed_deposit() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  expect [output] = tx.outputs
  validate_native(
    Transaction {
      ..tx,
      outputs: [Output { ..output, value: output.value |> add("", "", -1) }],
    },
    old,
  )
}

test native_observation_requires_the_full_confirmation_gap() fail {
  let old = sample_feed()
  validate_native(native_update_tx(old, 2_099), old)
}

test native_observation_limits_the_validity_interval_width() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  validate_native(
    Transaction { ..tx, validity_range: interval.between(2_100, 2_601) },
    old,
  )
}

test native_observation_requires_a_finite_end() fail {
  let old = sample_feed()
  let tx = native_update_tx(old, 2_100)
  validate_native(
    Transaction { ..tx, validity_range: interval.after(2_100) },
    old,
  )
}

test native_outlying_sample_keeps_the_confirmed_price_in_stable_history() {
  let first = native_step(sample_feed(), 2 * price_scale, 2_100, params)
  let old = native_step(first, 2 * price_scale, 3_200, params)
  list.all(
    [price_scale / 2, 9 * price_scale],
    fn(spot) {
      let next = native_step(old, spot, 4_300, params)
      next.price == old.price && next.pending_price == spot
    },
  )
}

test native_warmup_confirms_two_matching_samples_without_a_clamp() {
  let rules = DweltParams { ..params, warmup: 2 }
  let first = native_step(sample_feed(), price_scale, 2_100, rules)
  let second = native_step(first, price_scale, 3_200, rules)
  let third = native_step(second, price_scale / 2, 4_300, rules)
  let fourth = native_step(third, price_scale / 2, 5_400, rules)
  and {
    first.price == 2 * price_scale,
    second.price == price_scale && second.confirmations == 2,
    third.price == price_scale,
    fourth.price == price_scale - price_scale * 5_000 * 1_100 / 600_000_000,
    list.length(fourth.checkpoints) == rules.max_checkpoints,
  }
}

test native_checkpoint_cadence_and_recovery_enforce_fresh_history() {
  let rules = DweltParams { ..params, checkpoint_every_ms: 2_200 }
  let start = sample_feed()
  let first = native_step(start, 2 * price_scale, 2_100, rules)
  let second = native_step(first, 2 * price_scale, 3_200, rules)
  let third = native_step(second, 2 * price_scale, 4_300, rules)
  let fourth = native_step(third, 2 * price_scale, 5_400, rules)
  let later = native_step(fourth, price_scale, 14_201, rules)
  and {
    first.checkpoints == [],
    second.checkpoints == [
      Checkpoint { time: 3_200, cumulative: 4_400 * price_scale },
    ],
    third.checkpoints == second.checkpoints,
    fourth.checkpoints == [
      Checkpoint { time: 5_400, cumulative: 8_800 * price_scale },
      ..second.checkpoints
    ],
    later.confirmations == 0,
    later.cumulative == 0,
    later.checkpoints == [Checkpoint { time: 14_201, cumulative: 0 }],
  }
}

test native_rate_limit_and_accumulation_hold_over_accepted_intervals() {
  let first = native_step(sample_feed(), 2 * price_scale, 2_100, params)
  let old = native_step(first, 2 * price_scale, 3_200, params)
  list.all(
    [1_100, 1_500, 2_250, 4_500, 6_000],
    fn(elapsed) {
      list.all(
        [price_scale / 100, 6 * price_scale],
        fn(target) {
          let next = native_step(
            FeedDatum { ..old, pending_price: target },
            target,
            old.last_obs + elapsed,
            params,
          )
          and {
            next.price > 0,
            abs(next.price - old.price) <= old.price * 5_000 * elapsed / 600_000_000,
            next.price != old.price,
            next.cumulative == old.cumulative + old.price * elapsed,
            next.cumulative > old.cumulative,
            list.length(next.checkpoints) <= params.max_checkpoints,
          }
        },
      )
    },
  )
}

fn warmed_native() -> FeedDatum {
  let first = native_step(sample_feed(), price_scale, 2_100, params)
  native_step(first, price_scale, 3_200, params)
}

test native_reader_reports_twap_depth_and_anchor_bounds() {
  let reading = native_read(warmed_native(), 400, 2, 3_900)
  and {
    reading.twap == price_scale,
    reading.confirmed == price_scale,
    reading.depth == 50_000_000,
    reading.as_of == 3_200,
    reading.confirmations == 2,
    reading.effective_window_ms == 400,
    reader.anchor_ok(
      105_000,
      reader.FeedReading { ..reading, twap: 100_000 },
      500,
    ),
    reader.anchor_ok(
      95_000,
      reader.FeedReading { ..reading, twap: 100_000 },
      500,
    ),
    !reader.anchor_ok(
      105_001,
      reader.FeedReading { ..reading, twap: 100_000 },
      500,
    ),
    !reader.anchor_ok(
      94_999,
      reader.FeedReading { ..reading, twap: 100_000 },
      500,
    ),
  }
}

test native_reader_waits_for_warmup() fail {
  let first = native_step(sample_feed(), price_scale, 3_200, params)
  native_read(first, 400, 1, 3_900).twap > 0
}

test native_reader_rejects_short_history() fail {
  native_read(warmed_native(), 401, 2, 3_900).twap > 0
}

test native_reader_rejects_a_stale_transaction_end() fail {
  native_read(warmed_native(), 400, 2, 4_201).twap > 0
}

test native_reader_requires_the_pinned_feed_nft() fail {
  let output = feed_output(warmed_native())
  let other_feed = from_lovelace(2_000_000)
    |> add(test_feed_policy, feed_name(test_ref(8)), 1)
  native_read_output(
    Output { ..output, value: other_feed },
    400,
    2,
    3_600,
    3_900,
  ).twap > 0
}

test native_reader_requires_the_pinned_feed_address() fail {
  let output = feed_output(warmed_native())
  native_read_output(
    Output { ..output, address: from_script(pool_policy) },
    400,
    2,
    3_600,
    3_900,
  ).twap > 0
}

test native_first_readable_average_excludes_the_registration_price() {
  let datum = warmed_native()
  let reading = native_read(datum, 400, 1, 3_900)
  and {
    sample_feed().price == 2 * price_scale,
    datum.cumulative == 4_400 * price_scale,
    datum.checkpoints == [
      Checkpoint { time: 3_200, cumulative: datum.cumulative },
    ],
    reading.twap == price_scale,
  }
}

test native_average_after_a_gap_excludes_the_reinit_price() {
  let reset = native_step(warmed_native(), 8 * price_scale, 9_201, params)
  let first = native_step(reset, 3 * price_scale, 10_301, params)
  let second = native_step(first, 3 * price_scale, 11_401, params)
  let reading = native_read_output(feed_output(second), 500, 1, 11_901, 12_001)
  and {
    reset.confirmations == 0,
    first.checkpoints == [],
    second.checkpoints == [
      Checkpoint { time: 11_401, cumulative: second.cumulative },
    ],
    reading.twap == 3 * price_scale,
  }
}

fn constant_native_feed(price: Int, rules: DweltParams) -> FeedDatum {
  let start = history.initial(pool_source, price, 50_000_000, 1_000, 1_100)
  let first = native_step(start, price, 2_100, rules)
  native_step(first, price, 3_200, rules)
}

test native_movement_stays_within_the_elapsed_rate_limit(
  (price_sample, elapsed_sample, rate_sample) via test_words,
) {
  let price = 1 + price_sample * 1_000_000_000
  let elapsed = 1_100 + elapsed_sample % 4_901
  let rate = 1 + rate_sample % 10_000
  let rules = DweltParams { ..params, max_move_bps_per_min: rate }
  let old = constant_native_feed(price, rules)
  let at = old.last_obs + elapsed
  let above = old.price * 3
  let below = old.price / 2 + old.price % 2
  let up = native_step(
    FeedDatum { ..old, pending_price: above },
    above,
    at,
    rules,
  )
  let down = native_step(
    FeedDatum { ..old, pending_price: below },
    below,
    at,
    rules,
  )
  let maximum = price * rate * elapsed / 600_000_000
  and {
    up.price == price + maximum,
    down.price == price - maximum && down.price > 0,
    up.cumulative == old.cumulative + price * elapsed,
    down.cumulative == up.cumulative,
  }
}

test native_twap_of_a_constant_price_matches_that_price(
  (price_sample, elapsed_sample, carry_sample) via test_words,
) {
  let price = 1 + price_sample * 1_000_000_000
  let warmed = constant_native_feed(price, params)
  let at = warmed.last_obs + 1_100 + elapsed_sample % 4_901
  let next = native_step(warmed, price, at, params)
  let read_at = at + carry_sample % 901
  let window = read_at - warmed.last_obs
  let reading = native_read_output(
    feed_output(next),
    window,
    2,
    read_at,
    read_at + 100,
  )
  and {
    reading.twap == price,
    reading.effective_window_ms == window,
    reading.confirmed == price,
  }
}
