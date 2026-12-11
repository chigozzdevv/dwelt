use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, verify_ed25519_signature}
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{
  Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}
use history.{bounds}
use reader.{anchor_ok, read}
use schema.{Asset, Checkpoint, FeedDatum, ada, max_confirmations, price_scale}

const pool_marker = "POOL"

const pool_rent = 3_000_000

const child_rent = 2_000_000

const id_limit = 18_446_744_073_709_551_616

const bps = 10_000

const max_ltv = 6_000

const liquidation_ltv = 7_500

const liquidation_factor = 10_500

const borrow_fee_bps = 50

const max_report_age_ms = 120_000

const max_report_deviation_bps = 500

pub type Market {
  seed: OutputReference,
  feed_policy: PolicyId,
  feed_name: AssetName,
  collateral: Asset,
  window_ms: Int,
  max_staleness_ms: Int,
  warmup: Int,
  reporter_key: Option<ByteArray>,
}

pub type Cell {
  Pool { cash: Int, debt: Int, shares: Int, next_id: Int }
  Receipt { id: Int, lender: VerificationKeyHash, shares: Int }
  Loan { id: Int, borrower: VerificationKeyHash, collateral: Int, debt: Int }
}

pub type MintAction {
  Bootstrap { pool_ix: Int }
  Adjust
}

pub type SignedQuote {
  price: Int,
  observed_at: Int,
  expires_at: Int,
  signature: ByteArray,
}

type QuoteMessage {
  domain: ByteArray,
  market: PolicyId,
  price: Int,
  observed_at: Int,
  expires_at: Int,
}

pub type Action {
  Deposit {
    lender: VerificationKeyHash,
    amount: Int,
    pool_ix: Int,
    receipt_ix: Int,
  }
  Withdraw { shares: Int, pool_ix: Int, receipt_ix: Option<Int> }
  Borrow {
    borrower: VerificationKeyHash,
    debt: Int,
    collateral: Int,
    pool_ix: Int,
    loan_ix: Int,
  }
  Repay { amount: Int, pool_ix: Int, loan_ix: Option<Int> }
  AddCollateral { amount: Int, pool_ix: Int, loan_ix: Int }
  WithdrawCollateral { amount: Int, pool_ix: Int, loan_ix: Int }
  Liquidate {
    liquidator: VerificationKeyHash,
    pool_ix: Int,
    quote: Option<SignedQuote>,
  }
  FollowPool
}

validator lending(market: Market) {
  mint(action: MintAction, policy: PolicyId, tx: Transaction) {
    when action is {
      Bootstrap { pool_ix } -> {
        expect valid_market(market, policy)
        expect
          list.any(
            tx.inputs,
            fn(input) { input.output_reference == market.seed },
          )
        expect [] = script_inputs(tx)
        expect exact_mint(tx, policy, [Pair(pool_marker, 1)])
        continues(
          tx,
          pool_ix,
          policy,
          market.collateral,
          Pool { cash: 0, debt: 0, shares: 0, next_id: 0 },
        )
      }
      Adjust -> {
        expect [pool] = list.filter(
          script_inputs(tx),
          fn(input) {
            assets.quantity_of(input.output.value, policy, pool_marker) == 1
          },
        )
        expect Pool { .. } = read_cell(pool.output, policy, market.collateral)
        True
      }
    }
  }

  spend(
    datum: Option<Cell>,
    action: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let inputs = script_inputs(tx)
    expect Some(own) = list.find(
      inputs,
      fn(input) { input.output_reference == own_ref },
    )
    expect Script(policy) = own.output.address.payment_credential
    expect Some(cell) = datum
    expect cell == read_cell(own.output, policy, market.collateral)
    let others = list.filter(
      inputs,
      fn(input) { input.output_reference != own_ref },
    )
    when cell is {
      Pool { .. } -> spend_pool(tx, action, market, policy, cell, others)
      _ -> {
        expect FollowPool = action
        expect [pool] = others
        expect Pool { .. } = read_cell(pool.output, policy, market.collateral)
        True
      }
    }
  }

  else(_) {
    fail
  }
}

fn spend_pool(
  tx: Transaction,
  action: Action,
  market: Market,
  policy: PolicyId,
  state: Cell,
  others: List<Input>,
) -> Bool {
  expect Pool { cash, debt, shares, next_id } = state
  let (pool_ix, next, child, mint) = when action is {
    Deposit { lender, amount, pool_ix, receipt_ix } -> {
      expect [] = others
      expect signed(tx, lender) && amount > 0 && next_id < id_limit
      let issued = if shares == 0 {
        amount
      } else {
        expect cash + debt > 0
        amount * shares / ( cash + debt )
      }
      expect issued > 0
      let next = Pool {
        cash: cash + amount,
        debt,
        shares: shares + issued,
        next_id: next_id + 1,
      }
      (
        pool_ix,
        next,
        Some((receipt_ix, Receipt { id: next_id, lender, shares: issued })),
        [Pair(receipt_marker(next_id), 1)],
      )
    }
    Withdraw { shares: requested, pool_ix, receipt_ix } -> {
      expect [input] = others
      let receipt = read_cell(input.output, policy, market.collateral)
      expect Receipt { id, lender, shares: owned } = receipt
      expect id < next_id && owned <= shares
      expect requested > 0 && requested <= owned
      let nav = cash + debt
      let full = requested == owned
      // At zero NAV, anyone can clear a worthless receipt while its rent
      // remains payable to the original lender.
      expect signed(tx, lender) || nav == 0 && full
      let claim = requested * nav / shares
      expect claim <= cash && ( claim > 0 || full )
      expect
        paid(
          tx,
          market.collateral,
          lender,
          claim + if full {
            child_rent
          } else {
            0
          },
          0,
        )
      let next = Pool {
        cash: cash - claim,
        debt,
        shares: shares - requested,
        next_id,
      }
      let (child, mint) = exit_or_continue(
        full,
        receipt_ix,
        Receipt { id, lender, shares: owned - requested },
        receipt_marker(id),
      )
      (pool_ix, next, child, mint)
    }
    Borrow { borrower, debt: principal, collateral, pool_ix, loan_ix } -> {
      expect [] = others
      expect signed(tx, borrower) && principal > 0 && principal <= cash
      expect collateral > 0 && next_id < id_limit
      let fee = ceil_div(principal * borrow_fee_bps, bps)
      let proceeds = principal - fee
      expect proceeds > 0
      expect within_ltv(principal, collateral, read_native(tx, market).twap)
      expect paid(tx, market.collateral, borrower, proceeds, 0)
      let next = Pool {
        cash: cash - proceeds,
        debt: debt + principal,
        shares,
        next_id: next_id + 1,
      }
      (
        pool_ix,
        next,
        Some(
          (loan_ix, Loan { id: next_id, borrower, collateral, debt: principal }),
        ),
        [Pair(loan_marker(next_id), 1)],
      )
    }
    Repay { amount, pool_ix, loan_ix } -> {
      let loan = current_loan(others, policy, market.collateral, next_id, debt)
      expect Loan { id, borrower, collateral, debt: remaining } = loan
      expect signed(tx, borrower) && amount > 0 && amount <= remaining
      let full = amount == remaining
      expect
        !full || paid(tx, market.collateral, borrower, child_rent, collateral)
      let next = Pool {
        cash: cash + amount,
        debt: debt - amount,
        shares,
        next_id,
      }
      let (child, mint) = exit_or_continue(
        full,
        loan_ix,
        Loan { id, borrower, collateral, debt: remaining - amount },
        loan_marker(id),
      )
      (pool_ix, next, child, mint)
    }
    AddCollateral { amount, pool_ix, loan_ix } -> {
      let loan = current_loan(others, policy, market.collateral, next_id, debt)
      expect Loan { id, borrower, collateral, debt: remaining } = loan
      expect signed(tx, borrower) && amount > 0
      (
        pool_ix,
        state,
        Some(
          (
            loan_ix,
            Loan {
              id,
              borrower,
              collateral: collateral + amount,
              debt: remaining,
            },
          ),
        ),
        [],
      )
    }
    WithdrawCollateral { amount, pool_ix, loan_ix } -> {
      let loan = current_loan(others, policy, market.collateral, next_id, debt)
      expect Loan { id, borrower, collateral, debt: remaining } = loan
      expect signed(tx, borrower) && amount > 0 && amount < collateral
      let retained = collateral - amount
      expect within_ltv(remaining, retained, read_native(tx, market).twap)
      expect paid(tx, market.collateral, borrower, 0, amount)
      (
        pool_ix,
        state,
        Some(
          (
            loan_ix,
            Loan { id, borrower, collateral: retained, debt: remaining },
          ),
        ),
        [],
      )
    }
    Liquidate { liquidator, pool_ix, quote } -> {
      let loan = current_loan(others, policy, market.collateral, next_id, debt)
      expect Loan { id, borrower, collateral, debt: remaining } = loan
      expect signed(tx, liquidator)
      let reading = read_native(tx, market)
      expect is_liquidatable(remaining, collateral, reading.twap)
      expect
        report_allows(tx, market, policy, quote, reading, remaining, collateral)
      let (recovery, seize) = liquidation_amounts(
        remaining,
        collateral,
        reading.twap,
      )
      expect
        if liquidator == borrower {
          paid(tx, market.collateral, borrower, child_rent, collateral)
        } else {
          paid(tx, market.collateral, liquidator, 0, seize) && paid(
            tx,
            market.collateral,
            borrower,
            child_rent,
            collateral - seize,
          )
        }
      let next = Pool {
        cash: cash + recovery,
        debt: debt - remaining,
        shares,
        next_id,
      }
      (pool_ix, next, None, [Pair(loan_marker(id), -1)])
    }
    FollowPool -> fail
  }
  expect exact_mint(tx, policy, mint)
  expect continues(tx, pool_ix, policy, market.collateral, next)
  when child is {
    None -> True
    Some((child_ix, cell)) ->
      continues(tx, child_ix, policy, market.collateral, cell)
  }
}

fn current_loan(
  others: List<Input>,
  policy: PolicyId,
  asset: Asset,
  next_id: Int,
  total_debt: Int,
) -> Cell {
  expect [input] = others
  let loan = read_cell(input.output, policy, asset)
  expect Loan { id, debt, .. } = loan
  expect id < next_id && debt <= total_debt
  loan
}

fn exit_or_continue(
  full: Bool,
  output_ix: Option<Int>,
  cell: Cell,
  marker: AssetName,
) -> (Option<(Int, Cell)>, Pairs<AssetName, Int>) {
  if full {
    expect None = output_ix
    (None, [Pair(marker, -1)])
  } else {
    expect Some(ix) = output_ix
    (Some((ix, cell)), [])
  }
}

fn valid_market(market: Market, policy: PolicyId) -> Bool {
  and {
    bytearray.length(market.seed.transaction_id) == 32,
    market.seed.output_index >= 0,
    market.feed_policy != policy,
    bytearray.length(market.feed_policy) == 28,
    bytearray.length(market.feed_name) <= 32,
    market.collateral.policy_id != policy,
    bytearray.length(market.collateral.policy_id) == 28,
    bytearray.length(market.collateral.asset_name) <= 32,
    market.window_ms > 0,
    market.max_staleness_ms > 0,
    market.warmup > 0,
    market.warmup <= max_confirmations,
    when market.reporter_key is {
      None -> True
      Some(key) -> bytearray.length(key) == 32
    },
  }
}

fn read_native(tx: Transaction, market: Market) -> reader.FeedReading {
  let reading = read(
    tx,
    market.feed_policy,
    market.feed_name,
    market.window_ms,
    market.max_staleness_ms,
    market.warmup,
  )
  expect reading.base == market.collateral && reading.quote == ada
  reading
}

fn report_allows(
  tx: Transaction,
  market: Market,
  policy: PolicyId,
  quote: Option<SignedQuote>,
  reading: reader.FeedReading,
  debt: Int,
  collateral: Int,
) -> Bool {
  when quote is {
    None -> True
    Some(report) -> {
      expect Some(key) = market.reporter_key
      let (lower, upper) = bounds(tx.validity_range)
      expect report.observed_at > 0 && report.observed_at <= lower
      expect
        upper <= report.expires_at && report.expires_at <= report.observed_at + max_report_age_ms
      expect anchor_ok(report.price, reading, max_report_deviation_bps)
      expect is_liquidatable(debt, collateral, report.price)
      let message: Data = QuoteMessage {
        domain: "dwelt/lending/v1",
        market: policy,
        price: report.price,
        observed_at: report.observed_at,
        expires_at: report.expires_at,
      }
      verify_ed25519_signature(key, cbor.serialise(message), report.signature)
    }
  }
}

fn pool_value(policy: PolicyId, cash: Int) -> assets.Assets {
  assets.from_lovelace(pool_rent + cash) |> assets.add(policy, pool_marker, 1)
}

fn receipt_value(policy: PolicyId, id: Int) -> assets.Assets {
  assets.from_lovelace(child_rent) |> assets.add(policy, receipt_marker(id), 1)
}

fn loan_value(
  policy: PolicyId,
  id: Int,
  asset: Asset,
  collateral: Int,
) -> assets.Assets {
  assets.from_lovelace(child_rent)
    |> assets.add(policy, loan_marker(id), 1)
    |> assets.add(asset.policy_id, asset.asset_name, collateral)
}

fn has_cell_value(
  output: Output,
  policy: PolicyId,
  asset: Asset,
  cell: Cell,
) -> Bool {
  expect
    output.address == from_script(policy) && output.reference_script == None
  when cell is {
    Pool { cash, debt, shares, next_id } -> {
      expect cash >= 0 && debt >= 0 && shares >= 0
      expect shares > 0 || cash == 0 && debt == 0
      expect next_id >= 0 && next_id <= id_limit
      output.value == pool_value(policy, cash)
    }
    Receipt { id, lender, shares } -> {
      expect id >= 0 && id < id_limit && shares > 0
      expect bytearray.length(lender) == 28
      output.value == receipt_value(policy, id)
    }
    Loan { id, borrower, collateral, debt } -> {
      expect id >= 0 && id < id_limit && collateral > 0 && debt > 0
      expect bytearray.length(borrower) == 28
      output.value == loan_value(policy, id, asset, collateral)
    }
  }
}

fn read_cell(output: Output, policy: PolicyId, asset: Asset) -> Cell {
  expect InlineDatum(data) = output.datum
  expect cell: Cell = data
  expect has_cell_value(output, policy, asset, cell)
  cell
}

fn continues(
  tx: Transaction,
  ix: Int,
  policy: PolicyId,
  asset: Asset,
  cell: Cell,
) -> Bool {
  expect Some(output) = list.at(tx.outputs, ix)
  expect InlineDatum(data) = output.datum
  let expected: Data = cell
  expect data == expected
  has_cell_value(output, policy, asset, cell)
}

fn script_inputs(tx: Transaction) -> List<Input> {
  list.filter(
    tx.inputs,
    fn(input) {
      when input.output.address.payment_credential is {
        Script(_) -> True
        VerificationKey(_) -> False
      }
    },
  )
}

fn exact_mint(
  tx: Transaction,
  policy: PolicyId,
  mint: Pairs<AssetName, Int>,
) -> Bool {
  dict.to_pairs(assets.tokens(tx.mint, policy)) == mint
}

fn signed(tx: Transaction, signer: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, signer)
}

fn paid(
  tx: Transaction,
  asset: Asset,
  recipient: VerificationKeyHash,
  lovelace: Int,
  collateral: Int,
) -> Bool {
  let (ada_paid, collateral_paid) = list.foldl(
    tx.outputs,
    (0, 0),
    fn(out, total) {
      if out.address.payment_credential == VerificationKey(recipient) {
        (
          total.1st + assets.lovelace_of(out.value),
          total.2nd + assets.quantity_of(
            out.value,
            asset.policy_id,
            asset.asset_name,
          ),
        )
      } else {
        total
      }
    },
  )
  ada_paid >= lovelace && collateral_paid >= collateral
}

fn receipt_marker(id: Int) -> AssetName {
  bytearray.concat("R", bytearray.from_int_big_endian(id, 8))
}

fn loan_marker(id: Int) -> AssetName {
  bytearray.concat("L", bytearray.from_int_big_endian(id, 8))
}

fn ceil_div(top: Int, bottom: Int) -> Int {
  ( top + bottom - 1 ) / bottom
}

fn within_ltv(debt: Int, collateral: Int, price: Int) -> Bool {
  debt * bps * price_scale <= collateral * price * max_ltv
}

fn is_liquidatable(debt: Int, collateral: Int, price: Int) -> Bool {
  debt * bps * price_scale >= collateral * price * liquidation_ltv
}

fn liquidation_amounts(debt: Int, collateral: Int, price: Int) -> (Int, Int) {
  let seize = ceil_div(debt * liquidation_factor * price_scale, price * bps)
  if seize <= collateral {
    (debt, seize)
  } else {
    (
      collateral * price * bps / ( liquidation_factor * price_scale ),
      collateral,
    )
  }
}

const test_borrower =
  #"22222222222222222222222222222222222222222222222222222222"

const test_lender = #"33333333333333333333333333333333333333333333333333333333"

const test_liquidator =
  #"44444444444444444444444444444444444444444444444444444444"

const test_asset = Asset { policy_id: test_settings_policy, asset_name: "tMIN" }

fn test_market() -> Market {
  Market {
    seed: mock_output_reference(0),
    feed_policy: test_settings_policy,
    feed_name: "feed",
    collateral: test_asset,
    window_ms: 60_000,
    max_staleness_ms: 30_000,
    warmup: 3,
    reporter_key: None,
  }
}

fn test_cell(cell: Cell) -> Output {
  let value = when cell is {
    Pool { cash, .. } -> pool_value(test_policy_id, cash)
    Receipt { id, .. } -> receipt_value(test_policy_id, id)
    Loan { id, collateral, .. } ->
      loan_value(test_policy_id, id, test_asset, collateral)
  }
  Output {
    address: from_script(test_policy_id),
    value,
    datum: InlineDatum(cell),
    reference_script: None,
  }
}

fn test_input(index: Int, output: Output) -> Input {
  Input { output_reference: mock_output_reference(index), output }
}

fn test_payout(
  key: VerificationKeyHash,
  lovelace: Int,
  collateral: Int,
) -> Output {
  Output {
    address: from_verification_key(key),
    value: assets.from_lovelace(lovelace)
      |> assets.add(test_asset.policy_id, test_asset.asset_name, collateral),
    datum: NoDatum,
    reference_script: None,
  }
}

fn test_feed(price: Int, base: Asset) -> Input {
  let datum = FeedDatum {
    base,
    quote: ada,
    price,
    last_obs: 95_000,
    last_obs_upper: 96_000,
    confirmations: 3,
    cumulative: price * 55_000,
    pending_price: price,
    depth: 10_000_000,
    checkpoints: [Checkpoint { time: 40_000, cumulative: 0 }],
  }
  test_input(
    5,
    Output {
      address: from_script(test_settings_policy),
      value: assets.from_lovelace(3_000_000)
        |> assets.add(test_settings_policy, "feed", 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  )
}

fn test_pool(cash: Int, debt: Int, shares: Int, next_id: Int) -> Cell {
  Pool { cash, debt, shares, next_id }
}

fn test_loan(collateral: Int, debt: Int) -> Cell {
  Loan { id: 1, borrower: test_borrower, collateral, debt }
}

fn check_spend(state: Cell, action: Action, tx: Transaction) -> Bool {
  lending.spend(
    test_market(),
    Some(state),
    action,
    mock_output_reference(1),
    tx,
  )
}

test bootstrap_creates_empty_pool() {
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    outputs: [test_cell(test_pool(0, 0, 0, 0))],
    mint: assets.from_asset(test_policy_id, pool_marker, 1),
  }
  lending.mint(test_market(), Bootstrap { pool_ix: 0 }, test_policy_id, tx)
}

test second_lender_buys_shares_at_current_nav() {
  let old = test_pool(18_000_000, 12_000_000, 20_000_000, 2)
  let receipt = Receipt { id: 2, lender: test_lender, shares: 6_000_000 }
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old))],
    outputs: [
      test_cell(test_pool(27_000_000, 12_000_000, 26_000_000, 3)),
      test_cell(receipt),
    ],
    mint: assets.from_asset(test_policy_id, receipt_marker(2), 1),
    extra_signatories: [test_lender],
  }
  and {
    lending.mint(test_market(), Adjust, test_policy_id, tx),
    check_spend(
      old,
      Deposit {
        lender: test_lender,
        amount: 9_000_000,
        pool_ix: 0,
        receipt_ix: 1,
      },
      tx,
    ),
  }
}

test partial_withdraw_keeps_receipt_and_pro_rata_cash() {
  let old = test_pool(25_000_000, 5_000_000, 20_000_000, 2)
  let receipt = Receipt { id: 0, lender: test_lender, shares: 10_000_000 }
  let retained = Receipt { id: 0, lender: test_lender, shares: 6_000_000 }
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old)), test_input(2, test_cell(receipt))],
    outputs: [
      test_cell(test_pool(19_000_000, 5_000_000, 16_000_000, 2)),
      test_cell(retained),
      test_payout(test_lender, 6_000_000, 0),
    ],
    extra_signatories: [test_lender],
  }
  and {
    check_spend(
      old,
      Withdraw { shares: 4_000_000, pool_ix: 0, receipt_ix: Some(1) },
      tx,
    ),
    lending.spend(
      test_market(),
      Some(receipt),
      FollowPool,
      mock_output_reference(2),
      tx,
    ),
  }
}

fn test_receipt_close(
  cash: Int,
  total_shares: Int,
  payer: VerificationKeyHash,
  rent_recipient: VerificationKeyHash,
) -> Bool {
  let old = test_pool(cash, 0, total_shares, 2)
  let receipt = Receipt { id: 0, lender: test_lender, shares: 1 }
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old)), test_input(2, test_cell(receipt))],
    outputs: [
      test_cell(test_pool(cash, 0, total_shares - 1, 2)),
      test_payout(rent_recipient, child_rent, 0),
    ],
    mint: assets.from_asset(test_policy_id, receipt_marker(0), -1),
    extra_signatories: [payer],
  }
  check_spend(old, Withdraw { shares: 1, pool_ix: 0, receipt_ix: None }, tx)
}

test a_dust_receipt_can_close_and_recover_its_rent() {
  test_receipt_close(1, 5, test_lender, test_lender)
}

test anyone_can_close_the_last_zero_nav_receipt_for_its_lender() {
  test_receipt_close(0, 1, test_borrower, test_lender)
}

test positive_nav_receipt_requires_its_lender_even_if_claim_rounds_down_to_zero() fail {
  test_receipt_close(1, 5, test_borrower, test_lender)
}

test zero_nav_receipt_rent_still_belongs_to_the_original_lender() fail {
  test_receipt_close(0, 1, test_borrower, test_borrower)
}

fn test_borrow() -> Transaction {
  let old = test_pool(20_000_000, 0, 20_000_000, 1)
  Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old))],
    reference_inputs: [test_feed(2 * price_scale, test_asset)],
    outputs: [
      test_cell(test_pool(8_060_000, 12_000_000, 20_000_000, 2)),
      test_cell(test_loan(10_000_000, 12_000_000)),
      test_payout(test_borrower, 11_940_000, 0),
    ],
    mint: assets.from_asset(test_policy_id, loan_marker(1), 1),
    validity_range: interval.between(100_000, 110_000),
    extra_signatories: [test_borrower],
  }
}

fn check_test_borrow(tx: Transaction) -> Bool {
  check_spend(
    test_pool(20_000_000, 0, 20_000_000, 1),
    Borrow {
      borrower: test_borrower,
      debt: 12_000_000,
      collateral: 10_000_000,
      pool_ix: 0,
      loan_ix: 1,
    },
    tx,
  )
}

test borrow_accepts_exact_ltv_limit_and_accrues_rounded_fee() {
  check_test_borrow(test_borrow())
}

test borrow_requires_price_fresh_through_validation_upper_bound() fail {
  check_test_borrow(
    Transaction {
      ..test_borrow(),
      validity_range: interval.between(100_000, 125_001),
    },
  )
}

test borrow_requires_the_exact_collateral_pair() fail {
  check_test_borrow(
    Transaction {
      ..test_borrow(),
      reference_inputs: [test_feed(2 * price_scale, ada)],
    },
  )
}

test debt_and_collateral_reduction_use_the_ltv_limit_without_early_rounding() {
  and {
    within_ltv(12_000_000, 10_000_000, 2 * price_scale),
    !within_ltv(12_000_001, 10_000_000, 2 * price_scale),
    !within_ltv(12_000_000, 9_999_999, 2 * price_scale),
    is_liquidatable(7_500_000, 10_000_000, price_scale),
    !is_liquidatable(7_499_999, 10_000_000, price_scale),
    ceil_div(201 * borrow_fee_bps, bps) == 2,
  }
}

test borrowers_can_repay_principal_or_add_collateral_without_a_feed() {
  let old = test_pool(8_060_000, 12_000_000, 20_000_000, 2)
  let loan = test_loan(10_000_000, 12_000_000)
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old)), test_input(2, test_cell(loan))],
    extra_signatories: [test_borrower],
  }
  and {
    check_spend(
      old,
      Repay { amount: 2_000_000, pool_ix: 0, loan_ix: Some(1) },
      Transaction {
        ..tx,
        outputs: [
          test_cell(test_pool(10_060_000, 10_000_000, 20_000_000, 2)),
          test_cell(test_loan(10_000_000, 10_000_000)),
        ],
      },
    ),
    check_spend(
      old,
      Repay { amount: 12_000_000, pool_ix: 0, loan_ix: None },
      Transaction {
        ..tx,
        outputs: [
          test_cell(test_pool(20_060_000, 0, 20_000_000, 2)),
          test_payout(test_borrower, child_rent, 10_000_000),
        ],
        mint: assets.from_asset(test_policy_id, loan_marker(1), -1),
      },
    ),
    check_spend(
      old,
      AddCollateral { amount: 1_000_000, pool_ix: 0, loan_ix: 1 },
      Transaction {
        ..tx,
        outputs: [test_cell(old), test_cell(test_loan(11_000_000, 12_000_000))],
      },
    ),
    check_spend(
      old,
      WithdrawCollateral { amount: 2_000_000, pool_ix: 0, loan_ix: 1 },
      Transaction {
        ..tx,
        outputs: [
          test_cell(old),
          test_cell(test_loan(8_000_000, 12_000_000)),
          test_payout(test_borrower, 2_000_000, 2_000_000),
        ],
        reference_inputs: [test_feed(3 * price_scale, test_asset)],
        validity_range: interval.between(100_000, 110_000),
      },
    ),
  }
}

fn test_liquidation(
  price: Int,
  expected_recovery: Int,
  expected_seize: Int,
) -> Bool {
  let old = test_pool(8_060_000, 12_000_000, 20_000_000, 2)
  let loan = test_loan(10_000_000, 12_000_000)
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old)), test_input(2, test_cell(loan))],
    reference_inputs: [test_feed(price, test_asset)],
    outputs: [
      test_cell(test_pool(8_060_000 + expected_recovery, 0, 20_000_000, 2)),
      test_payout(test_liquidator, 2_000_000, expected_seize),
      test_payout(test_borrower, child_rent, 10_000_000 - expected_seize),
    ],
    mint: assets.from_asset(test_policy_id, loan_marker(1), -1),
    validity_range: interval.between(100_000, 110_000),
    extra_signatories: [test_liquidator],
  }
  check_spend(
    old,
    Liquidate { liquidator: test_liquidator, pool_ix: 0, quote: None },
    tx,
  )
}

test solvent_liquidation_collects_all_debt_and_returns_surplus() {
  test_liquidation(15 * price_scale / 10, 12_000_000, 8_400_000)
}

test insolvent_liquidation_books_only_available_recovery_and_writes_off_balance() {
  test_liquidation(price_scale, 9_523_809, 10_000_000)
}

test healthy_collateral_is_not_eligible_for_liquidation() fail {
  test_liquidation(2 * price_scale, 12_000_000, 6_300_000)
}

test borrow_requires_the_borrower_to_authorize_the_loan() fail {
  check_test_borrow(
    Transaction { ..test_borrow(), extra_signatories: [test_lender] },
  )
}

test fee_remains_in_pool_cash_after_borrowing() fail {
  let tx = test_borrow()
  check_test_borrow(
    Transaction {
      ..tx,
      outputs: [
        test_cell(test_pool(8_000_000, 12_000_000, 20_000_000, 2)),
        test_cell(test_loan(10_000_000, 12_000_000)),
        test_payout(test_borrower, 11_940_000, 0),
      ],
    },
  )
}

test lenders_can_only_redeem_against_available_cash() fail {
  let old = test_pool(3_000_000, 10_000_000, 13_000_000, 2)
  let receipt = Receipt { id: 0, lender: test_lender, shares: 6_000_000 }
  let tx = Transaction {
    ..placeholder,
    inputs: [test_input(1, test_cell(old)), test_input(2, test_cell(receipt))],
    extra_signatories: [test_lender],
  }
  check_spend(
    old,
    Withdraw { shares: 6_000_000, pool_ix: 0, receipt_ix: None },
    tx,
  )
}

fn test_report(price: Int, expiry: Int, signature: ByteArray) -> Bool {
  let market = Market {
    ..test_market(),
    reporter_key: Some(
      #"8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c",
    ),
  }
  let tx = Transaction {
    ..placeholder,
    reference_inputs: [test_feed(15 * price_scale / 10, test_asset)],
    validity_range: interval.between(100_000, 110_000),
  }
  report_allows(
    tx,
    market,
    test_policy_id,
    Some(
      SignedQuote { price, observed_at: 100_000, expires_at: expiry, signature },
    ),
    read_native(tx, market),
    12_000_000,
    10_000_000,
  )
}

test report_accepts_mesh_encoding_and_a_valid_ed25519_signature() {
  // Mesh serializeData and a deterministic Ed25519 fixture key produced this signature.
  test_report(
    1_500_000_000_000,
    110_000,
    #"f4669433e5de0bf17414a4928c1fdd2785411ff27b2be78362579e7f45320e107b6b83b332ba6a1f396723784d527aff56954a06fa6f157190ba168bb03a800c",
  )
}

test a_signed_report_must_agree_with_the_native_anchor() fail {
  test_report(
    1_400_000_000_000,
    110_000,
    #"73caefe05415695947341381047348858ffcd1821fd84fe1b838ce843dee947731a5ca5afce06dfd8561e5b5f8aa5e4dc106b3de357dbcb3dd3d9cfad049870f",
  )
}

test a_report_must_cover_the_entire_transaction_interval() fail {
  test_report(
    1_500_000_000_000,
    109_999,
    #"f4669433e5de0bf17414a4928c1fdd2785411ff27b2be78362579e7f45320e107b6b83b332ba6a1f396723784d527aff56954a06fa6f157190ba168bb03a800c",
  )
}
