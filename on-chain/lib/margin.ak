use aiken/math.{max, min}

const bps_scale = 10_000

pub fn valid_open(
  size: Int,
  margin: Int,
  reserve: Int,
  max_leverage: Int,
  maintenance_bps: Int,
) -> Bool {
  and {
    size > 0,
    margin > 0,
    size <= reserve,
    max_leverage >= 1,
    size <= margin * max_leverage,
    maintenance_bps > 0,
    maintenance_bps <= bps_scale,
    margin * bps_scale > size * maintenance_bps,
  }
}

pub fn equity_change(
  size: Int,
  directional_price_change: Int,
  exit_price: Int,
  margin: Int,
  reserve: Int,
) -> Int {
  max(
    -margin * exit_price,
    min(reserve * exit_price, size * directional_price_change),
  )
}

pub fn liquidatable(
  scaled_pnl: Int,
  exit_price: Int,
  size: Int,
  margin: Int,
  maintenance_bps: Int,
) -> Bool {
  ( margin * exit_price + scaled_pnl ) * bps_scale <= size * maintenance_bps * exit_price
}

pub fn payouts(
  scaled_pnl: Int,
  exit_price: Int,
  margin: Int,
  reserve: Int,
) -> Pair<Int, Int> {
  let pnl = if scaled_pnl < 0 {
    -(-scaled_pnl / exit_price)
  } else {
    scaled_pnl / exit_price
  }
  Pair(margin + pnl, reserve - pnl)
}

test open_checks_leverage_and_entry_equity() {
  and {
    valid_open(100, 25, 100, 4, 2400),
    !valid_open(100, 24, 100, 4, 2400),
    !valid_open(100, 25, 99, 4, 2400),
    !valid_open(100, 25, 100, 4, 2500),
  }
}

test liquidates_at_exact_maintenance_boundary() {
  let scaled_pnl = equity_change(100, -1, 10, 20, 100)
  and {
    liquidatable(scaled_pnl, 10, 100, 20, 1000),
    !liquidatable(scaled_pnl + 1, 10, 100, 20, 1000),
    liquidatable(scaled_pnl - 1, 10, 100, 20, 1000),
  }
}

test payout_conserves_value_at_both_pnl_caps() {
  and {
    payouts(equity_change(100, 90, 10, 30, 200), 10, 30, 200) == Pair(230, 0),
    payouts(equity_change(100, -90, 10, 30, 200), 10, 30, 200) == Pair(0, 230),
  }
}

test fractional_payout_truncates_toward_zero_after_cap() {
  and {
    payouts(equity_change(100, -1, 60, 30, 200), 60, 30, 200) == Pair(29, 201),
    payouts(equity_change(100, 1, 60, 30, 200), 60, 30, 200) == Pair(31, 199),
  }
}
