use aiken/collection/list
use aiken/math.{abs, max}
use cardano/transaction.{Transaction}
use helpers.{test_policy_id}
use history
use reserves.{Minswap, Rule, Snapshot}
use schema.{Asset, DweltParams, FeedDatum, PoolSource, ada, price_scale}

pub type Rules {
  pools: List<Rule>,
  quorum: Int,
  max_spread_bps: Int,
  max_age: Int,
}

pub fn valid(rules: Rules) -> Bool {
  let pools = rules.pools
  expect [first, ..] = pools
  let n = list.length(pools)
  and {
    n <= 3,
    rules.quorum > n / 2 && rules.quorum <= n,
    rules.max_age > 0,
    rules.max_spread_bps > 0 && rules.max_spread_bps <= 1000,
    list.all(
      pools,
      fn(r) {
        reserves.valid(r, rules.max_age) && r.pool.base == first.pool.base
      },
    ),
    list.length(
      list.unique(
        list.map(
          pools,
          fn(r) { (r.pool.auth_policy, r.pool.auth_name, r.pool.lp_name) },
        ),
      ),
    ) == n,
  }
}

pub fn track(
  old: Snapshot,
  sample: Snapshot,
  previous_time: Int,
  threshold: Int,
  minimum: Int,
) -> Snapshot {
  let dx = sample.tokens - old.tokens
  let dy = sample.lovelace - old.lovelace
  let changed = if old.lovelace < minimum || sample.lovelace < minimum {
    0
  } else if dx * dy < 0 && abs(dx) * 10000 >= old.tokens * threshold && abs(dy) * 10000 >= old.lovelace * threshold {
    previous_time
  } else {
    old.changed_after
  }
  Snapshot { ..sample, changed_after: changed }
}

fn covers_sources(rules: Rules, indexes: List<Int>) -> Bool {
  list.length(indexes) == list.length(rules.pools) && list.unique(indexes) == indexes
}

pub fn sample(
  tx: Transaction,
  rules: Rules,
  indexes: List<Int>,
  lower: Int,
) -> List<Snapshot> {
  expect covers_sources(rules, indexes)
  list.map(
    list.zip(rules.pools, indexes),
    fn(pair) {
      let (rule, ix) = pair
      expect ix >= 0
      expect Some(input) = list.at(tx.reference_inputs, ix)
      reserves.read(input.output, rule, lower)
    },
  )
}

pub type Quote {
  price: Int,
  depth: Int,
}

fn close(a: Quote, b: Quote, bps: Int) -> Bool {
  ( b.price - a.price ) * 10000 <= a.price * bps
}

fn midpoint(a: Quote, b: Quote) -> Quote {
  Quote { price: ( a.price + b.price ) / 2, depth: a.depth + b.depth }
}

pub fn consensus(
  candidates: List<Quote>,
  quorum: Int,
  bps: Int,
) -> Option<Quote> {
  if list.length(candidates) < quorum {
    None
  } else {
    let ordered = list.sort(
      candidates,
      fn(a, b) {
        if a.price < b.price {
          Less
        } else if a.price > b.price {
          Greater
        } else {
          Equal
        }
      },
    )
    when ordered is {
      [a] -> Some(a)
      [a, b] ->
        if close(a, b, bps) {
          Some(midpoint(a, b))
        } else {
          None
        }
      [a, b, c] ->
        if close(a, c, bps) {
          Some(Quote { price: b.price, depth: a.depth + b.depth + c.depth })
        } else if quorum == 3 || close(a, b, bps) == close(b, c, bps) {
          None
        } else if close(a, b, bps) {
          Some(midpoint(a, b))
        } else {
          Some(midpoint(b, c))
        }
      _ -> None
    }
  }
}

pub fn decide(
  rules: Rules,
  states: List<Snapshot>,
  params: DweltParams,
  lower: Int,
  upper: Int,
) -> Option<Quote> {
  let candidates = list.filter_map(
    list.zip(rules.pools, states),
    fn(pair) {
      let (rule, s) = pair
      let price = s.lovelace * price_scale / s.tokens
      if s.lovelace >= max(rule.min_depth, params.min_depth) && price > 0 && s.changed_after > 0 && s.changed_after + rule.max_idle >= max(
        upper,
        lower + rules.max_age,
      ) {
        Some(Quote { price, depth: s.lovelace })
      } else {
        None
      }
    },
  )
  consensus(candidates, rules.quorum, rules.max_spread_bps)
}

pub fn advance(
  rules: Rules,
  params: DweltParams,
  old: FeedDatum,
  before: List<Snapshot>,
  fresh: List<Snapshot>,
  lower: Int,
  upper: Int,
) -> (FeedDatum, List<Snapshot>) {
  expect [first, ..] = rules.pools
  expect list.length(before) == list.length(rules.pools)
  let states = list.map(
    list.zip(list.zip(rules.pools, before), fresh),
    fn(group) {
      let ((rule, previous), current) = group
      track(
        previous,
        current,
        old.last_obs,
        rule.min_change_bps,
        max(rule.min_depth, params.min_depth),
      )
    },
  )
  let feed = when decide(rules, states, params, lower, upper) is {
    None -> history.initial(first.pool, 0, 0, lower, upper)
    Some(q) ->
      if old.depth == 0 || lower - old.last_obs > rules.max_age {
        history.initial(first.pool, q.price, q.depth, lower, upper)
      } else {
        history.observe_feed(
          old,
          first.pool,
          q.price,
          q.depth,
          lower,
          upper,
          params,
        )
      }
  }
  (feed, states)
}

test unchanged_liquidity_and_dust_do_not_count_as_activity() {
  let old = Snapshot { tokens: 10000, lovelace: 20000, changed_after: 5 }
  and {
    track(old, old, 100, 10, 1000) == old,
    track(
      old,
      Snapshot { ..old, tokens: 11000, lovelace: 22000 },
      100,
      10,
      1000,
    ).changed_after == 5,
    track(
      old,
      Snapshot { ..old, tokens: 10009, lovelace: 19900 },
      100,
      10,
      1000,
    ).changed_after == 5,
    track(
      old,
      Snapshot { ..old, tokens: 10010, lovelace: 19980 },
      100,
      10,
      1000,
    ).changed_after == 100,
    track(
      old,
      Snapshot { ..old, tokens: 10010, lovelace: 19980 },
      100,
      10,
      19981,
    ).changed_after == 0,
    track(
      old,
      Snapshot { ..old, tokens: 9990, lovelace: 20020 },
      100,
      10,
      20001,
    ).changed_after == 0,
  }
}

test depth_cannot_buy_votes() {
  let a = Quote { price: 10000, depth: 10 }
  let b = Quote { price: 10100, depth: 20 }
  let rich = Quote { price: 50000, depth: 100000000 }
  let low = Quote { ..rich, price: 50 }
  and {
    consensus([rich, b, a], 2, 100) == Some(Quote { price: 10050, depth: 30 }),
    consensus([b, low, a], 2, 100) == Some(Quote { price: 10050, depth: 30 }),
    consensus([b, a, Quote { price: 10008, depth: 50 }], 3, 100) == Some(
      Quote { price: 10008, depth: 80 },
    ),
    consensus([a, b, rich], 3, 100) == None,
    consensus([a], 2, 100) == None,
    consensus([a, b], 2, 99) == None,
    consensus([a, b, Quote { ..b, price: 10200 }], 2, 100) == None,
    consensus([a, low, rich], 2, 100) == None,
  }
}

fn test_rules() -> Rules {
  let pool = PoolSource {
    pool_script_hash: test_policy_id,
    auth_policy: test_policy_id,
    auth_name: #"4d5350",
    lp_name: Some(
      #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ),
    base: Asset { policy_id: test_policy_id, asset_name: "test" },
    quote: ada,
  }
  let rule = Rule {
    dex: Minswap,
    pool,
    min_depth: 1000,
    max_idle: 300,
    min_change_bps: 10,
  }
  let second = Rule {
    ..rule,
    pool: PoolSource {
      ..pool,
      lp_name: Some(
        #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ),
    },
  }
  Rules { pools: [rule, second], quorum: 2, max_spread_bps: 100, max_age: 100 }
}

test reject_duplicate_pools_and_minority_quorums() {
  let rules = test_rules()
  expect [a, b] = rules.pools
  and {
    valid(rules),
    !valid(Rules { ..rules, quorum: 1 }),
    !valid(Rules { ..rules, pools: [a, a] }),
    !valid(Rules { ..rules, pools: [a, Rule { ..b, max_idle: 100 }] }),
    !valid(Rules { ..rules, pools: [a, Rule { ..b, min_depth: 0 }] }),
    !valid(
      Rules {
        ..rules,
        pools: [a, Rule { ..b, pool: PoolSource { ..b.pool, base: ada } }],
      },
    ),
  }
}

test every_pool_requires_a_distinct_reference() {
  let rules = test_rules()
  and {
    covers_sources(rules, [3, 0]),
    !covers_sources(rules, [0]),
    !covers_sources(rules, [1, 1]),
    !covers_sources(rules, [2, 1, 0]),
  }
}

test both_depth_and_recent_activity_must_cover_the_entire_read_window() {
  let rules = test_rules()
  let params = DweltParams {
    paused: False,
    min_gap_ms: 1,
    max_width_ms: 10,
    max_move_bps_per_min: 50,
    min_depth: 500,
    checkpoint_every_ms: 5,
    max_checkpoints: 36,
    warmup: 2,
  }
  let active = Snapshot { tokens: 1000, lovelace: 1000, changed_after: 100 }
  let states = [active, active]
  and {
    decide(rules, states, params, 300, 310) == Some(
      Quote { price: price_scale, depth: 2000 },
    ),
    decide(rules, states, params, 301, 311) == None,
    decide(rules, states, params, 300, 401) == None,
    decide(rules, states, DweltParams { ..params, min_depth: 1001 }, 300, 310) == None,
    decide(
      rules,
      [active, Snapshot { ..active, lovelace: 999 }],
      params,
      300,
      310,
    ) == None,
    decide(
      rules,
      [active, Snapshot { ..active, changed_after: 0 }],
      params,
      300,
      310,
    ) == None,
  }
}
