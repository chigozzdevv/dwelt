use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Script, from_script}
use cardano/assets.{
  PolicyId, from_asset, from_lovelace, has_nft_strict, lovelace_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
  resolve_input,
}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
}
use market_report.{
  AdaEvidence, MarketPair, MarketReport, NightAda, PoolEvidence, PoolIdentity,
  PoolPoint, UsdcxUsd, advances, marker, timely,
}
use spot.{SpotReport, mock_report_datum}

pub type MarketFeedMint {
  Bootstrap { out_ix: Int }
}

pub type MarketFeedSpend {
  Update { out_ix: Int }
}

validator market_feed(
  owner: VerificationKeyHash,
  seed: OutputReference,
  market: MarketPair,
  max_pool_age_ms: Int,
) {
  mint(action: MarketFeedMint, policy: PolicyId, tx: Transaction) {
    let Bootstrap { out_ix } = action
    expect list.has(tx.extra_signatories, owner)
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
    expect dict.to_pairs(tokens(tx.mint, policy)) == [Pair(marker, 1)]
    expect Some(out) = list.at(tx.outputs, out_ix)
    timely(tx, report(out, policy), market, max_pool_age_ms)
  }

  spend(
    datum: Option<MarketReport>,
    action: MarketFeedSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let Update { out_ix } = action
    expect list.has(tx.extra_signatories, owner)
    let current = resolve_input(tx.inputs, own_ref)
    expect Script(policy) = current.address.payment_credential
    expect authentic(current, policy)
    expect InlineDatum(_) = current.datum
    expect Some(previous) = datum
    expect dict.is_empty(tokens(tx.mint, policy))
    expect Some(out) = list.at(tx.outputs, out_ix)
    let next = report(out, policy)
    and {
      lovelace_of(out.value) >= lovelace_of(current.value),
      advances(previous, next),
      timely(tx, next, market, max_pool_age_ms),
    }
  }

  else(_) {
    fail
  }
}

fn authentic(out: Output, policy: PolicyId) -> Bool {
  and {
    out.address == from_script(policy),
    out.reference_script == None,
    lovelace_of(out.value) > 0,
    has_nft_strict(out.value, policy, marker),
  }
}

fn report(out: Output, policy: PolicyId) -> MarketReport {
  expect authentic(out, policy)
  expect InlineDatum(data) = out.datum
  expect decoded: MarketReport = data
  decoded
}

const owner_key = #"22222222222222222222222222222222222222222222222222222222"

const max_pool_age = 15_000

const deposit = 4_000_000

const time_base = 1_000_000

const pool_identity =
  PoolIdentity {
    script: test_policy_id,
    policy: test_settings_policy,
    name: "pool",
  }

fn pool_evidence(price: Int, time: Int) -> PoolEvidence {
  let start = time - 900_000
  PoolEvidence {
    identity: pool_identity,
    price,
    observed_at: time,
    window_start: start,
    window_end: time,
    points: [
      PoolPoint {
        out_ref: mock_output_reference(3),
        observed_at: start,
        base_reserve: 1_000_000_000,
        quote_reserve: price / 1000,
      },
      PoolPoint {
        out_ref: mock_output_reference(4),
        observed_at: start + 450_000,
        base_reserve: 2_000_000_000,
        quote_reserve: price / 500,
      },
      PoolPoint {
        out_ref: mock_output_reference(5),
        observed_at: time,
        base_reserve: 3_000_000_000,
        quote_reserve: price * 3 / 1000,
      },
    ],
  }
}

fn night_report(observed_at: Int) -> MarketReport {
  MarketReport {
    price: 100_000_000_000,
    observed_at,
    expires_at: observed_at + max_pool_age,
    pool: pool_evidence(100_000_000_000, observed_at),
    ada: None,
  }
}

fn ada_report() -> AdaEvidence {
  AdaEvidence {
    out_ref: mock_output_reference(2),
    micro_usd: 600_000,
    observed_at: time_base + 1000,
    expires_at: time_base + 4000,
  }
}

fn usd_report(ada: AdaEvidence) -> MarketReport {
  MarketReport {
    price: 1_000_000_000_000,
    observed_at: ada.observed_at,
    expires_at: ada.expires_at,
    pool: pool_evidence(600_000_000_000, time_base + 900),
    ada: Some(ada),
  }
}

fn ada_input(proof: AdaEvidence) -> Input {
  Input {
    output_reference: proof.out_ref,
    output: Output {
      address: from_script(test_settings_policy),
      value: from_lovelace(deposit)
        |> assets.add(test_settings_policy, spot.marker, 1),
      datum: InlineDatum(
        mock_report_datum(
          SpotReport {
            micro_usd: proof.micro_usd,
            observed_at: proof.observed_at,
            expires_at: proof.expires_at,
          },
          6,
        ),
      ),
      reference_script: None,
    },
  }
}

fn output(quote: MarketReport, amount: Int) -> Output {
  let datum: Data = quote
  Output {
    address: from_script(test_policy_id),
    value: from_lovelace(amount) |> assets.add(test_policy_id, marker, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn bootstrap(market: MarketPair, quote: MarketReport, refs: List<Input>) -> Bool {
  market_feed.mint(
    owner_key,
    mock_output_reference(0),
    market,
    max_pool_age,
    Bootstrap { out_ix: 0 },
    test_policy_id,
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(0))],
      reference_inputs: refs,
      outputs: [output(quote, deposit)],
      mint: from_asset(test_policy_id, marker, 1),
      extra_signatories: [owner_key],
      validity_range: interval.between(time_base + 1200, time_base + 1500),
    },
  )
}

fn update(previous: MarketReport, next: MarketReport, amount: Int) -> Bool {
  market_feed.spend(
    owner_key,
    mock_output_reference(0),
    NightAda { pool: pool_identity },
    max_pool_age,
    Some(previous),
    Update { out_ix: 0 },
    mock_output_reference(1),
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: mock_output_reference(1),
          output: output(previous, deposit),
        },
      ],
      outputs: [output(next, amount)],
      extra_signatories: [owner_key],
      validity_range: interval.between(time_base + 1200, time_base + 1500),
    },
  )
}

test publishes_night_ada_without_preprod_ada_usd() {
  bootstrap(
    NightAda { pool: pool_identity },
    night_report(time_base + 1000),
    [],
  )
}

test requires_the_price_implied_by_the_reported_pool_reserves() fail {
  let quote = night_report(time_base + 1000)
  let mismatched = quote.price + 1
  bootstrap(
    NightAda { pool: pool_identity },
    MarketReport {
      ..quote,
      price: mismatched,
      pool: PoolEvidence { ..quote.pool, price: mismatched },
    },
    [],
  )
}

test publishes_usdcx_usd_with_pinned_ada_reference() {
  let ada = ada_report()
  bootstrap(
    UsdcxUsd { pool: pool_identity, ada_policy: test_settings_policy },
    usd_report(ada),
    [ada_input(ada)],
  )
}

test usdcx_report_cannot_outlive_ada_reference() fail {
  let ada = ada_report()
  bootstrap(
    UsdcxUsd { pool: pool_identity, ada_policy: test_settings_policy },
    MarketReport { ..usd_report(ada), expires_at: ada.expires_at + 1 },
    [ada_input(ada)],
  )
}

test updates_only_when_source_advances_and_deposit_is_preserved() {
  update(night_report(time_base + 500), night_report(time_base + 1000), deposit)
}

test repeated_pool_output_cannot_extend_its_lifetime() fail {
  update(
    night_report(time_base + 1000),
    night_report(time_base + 1000),
    deposit,
  )
}

test a_publication_cannot_withdraw_its_deposited_ada() fail {
  update(
    night_report(time_base + 500),
    night_report(time_base + 1000),
    deposit - 1,
  )
}
