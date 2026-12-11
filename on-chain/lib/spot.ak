use aiken/builtin
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/math.{min}
use cardano/address.{from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of}
use cardano/transaction.{InlineDatum, Output, Transaction}
use history.{bounds}

pub const marker = "AD"

pub const micros = 1_000_000

pub type SpotMarket {
  feed_script_hash: ScriptHash,
  feed_policy: PolicyId,
  feed_name: AssetName,
  max_staleness_ms: Int,
  max_leverage: Int,
  maintenance_bps: Int,
  outage_ms: Int,
}

pub type SpotReport {
  micro_usd: Int,
  observed_at: Int,
  expires_at: Int,
}

pub fn valid_outage_delay(market: SpotMarket) -> Bool {
  market.max_staleness_ms > 0 && market.outage_ms > market.max_staleness_ms
}

pub fn mark(tx: Transaction, market: SpotMarket) -> Int {
  let (lower, upper) = bounds(tx.validity_range)
  expect Some(report) = find_report(tx, market)
  expect valid_outage_delay(market)
  expect
    report.observed_at <= lower && upper <= effective_expiry(report, market)
  report.micro_usd * micros
}

pub fn confirmed_outage(tx: Transaction, market: SpotMarket) -> Bool {
  let (lower, _) = bounds(tx.validity_range)
  expect valid_outage_delay(market)
  expect Some(report) = find_report(tx, market)
  effective_expiry(report, market) + market.outage_ms <= lower
}

fn effective_expiry(report: SpotReport, market: SpotMarket) -> Int {
  min(report.expires_at, report.observed_at + market.max_staleness_ms)
}

fn find_report(tx: Transaction, market: SpotMarket) -> Option<SpotReport> {
  // The combined minting/spending validator publishes AD under its own hash.
  expect
    market.feed_script_hash == market.feed_policy && market.feed_name == marker
  when
    list.filter(
      tx.reference_inputs,
      fn(input) { is_report_output(input.output, market.feed_policy) },
    )
  is {
    [] -> None
    [input] -> Some(read_report(input.output))
    _ -> fail
  }
}

pub fn is_report_output(out: Output, policy: PolicyId) -> Bool {
  and {
    out.address == from_script(policy),
    out.reference_script == None,
    lovelace_of(out.value) > 0,
    has_nft_strict(out.value, policy, marker),
  }
}

pub fn read_report(output: Output) -> SpotReport {
  expect InlineDatum(data) = output.datum
  expect Pair(0, [inner]) = builtin.un_constr_data(data)
  expect Pair(2, [encoded_map]) = builtin.un_constr_data(inner)
  let fields = builtin.un_map_data(encoded_map)
  let micro_usd = int_field(fields, 0)
  let observed_at = int_field(fields, 1)
  let expires_at = int_field(fields, 2)
  expect int_field(fields, 3) == 6
  expect micro_usd > 0 && observed_at > 0 && expires_at > observed_at
  SpotReport { micro_usd, observed_at, expires_at }
}

pub fn timely_report(
  tx: Transaction,
  report: SpotReport,
  max_age_ms: Int,
) -> Bool {
  let (lower, upper) = bounds(tx.validity_range)
  and {
    report.observed_at <= lower,
    upper <= report.expires_at,
    report.expires_at <= report.observed_at + max_age_ms,
  }
}

fn int_field(fields: Pairs<Data, Data>, key: Int) -> Int {
  let encoded_key = builtin.i_data(key)
  expect [Pair(_, value)] = list.filter(
    fields,
    fn(field) { field.1st == encoded_key },
  )
  builtin.un_i_data(value)
}

pub fn mock_report_datum(report: SpotReport, precision: Int) -> Data {
  let fields = builtin.map_data(
    [
      Pair(builtin.i_data(0), builtin.i_data(report.micro_usd)),
      Pair(builtin.i_data(1), builtin.i_data(report.observed_at)),
      Pair(builtin.i_data(2), builtin.i_data(report.expires_at)),
      Pair(builtin.i_data(3), builtin.i_data(precision)),
    ],
  )
  builtin.constr_data(0, [builtin.constr_data(2, [fields])])
}
