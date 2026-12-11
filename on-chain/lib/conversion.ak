use aiken/builtin
use aiken/collection/list

pub type FxQuote {
  micro_usd: Int,
  observed_at: Int,
  expires_at: Int,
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
