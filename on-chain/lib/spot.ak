use aiken/builtin
use aiken/collection/list
use cardano/address.{from_script}
use cardano/assets.{PolicyId, has_nft_strict, lovelace_of}
use cardano/transaction.{InlineDatum, Output, Transaction}
use history.{bounds}

pub const marker = "AD"

pub type SpotReport {
  micro_usd: Int,
  observed_at: Int,
  expires_at: Int,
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
