use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{lovelace_of, quantity_of}
use cardano/transaction.{InlineDatum, Output}
use schema.{PoolDatum, PoolSource, ada}

pub type Dex {
  Minswap
  Sundae
  Rapid
}

pub type Rule {
  dex: Dex,
  pool: PoolSource,
  min_depth: Int,
  max_idle: Int,
  min_change_bps: Int,
}

pub type Snapshot {
  tokens: Int,
  lovelace: Int,
  changed_after: Int,
}

type SundaeDatum {
  identifier: ByteArray,
  assets: ((ByteArray, ByteArray), (ByteArray, ByteArray)),
  circulating: Int,
  bid_fee: Int,
  ask_fee: Int,
  manager: Data,
  market_open: Int,
  fees: Int,
}

type RapidDatum {
  policy_a: ByteArray,
  name_a: ByteArray,
  policy_b: ByteArray,
  name_b: ByteArray,
  treasury_a: Int,
  treasury_b: Int,
  fee_from: Data,
  authority_policy: ByteArray,
  authority_name: ByteArray,
  treasury_ab: Int,
  treasury_ba: Int,
  swap_ab: Int,
  swap_ba: Int,
  basis: Int,
  shares: ByteArray,
}

pub fn valid(rule: Rule, max_age: Int) -> Bool {
  let p = rule.pool
  and {
    p.quote == ada,
    bytearray.length(p.base.policy_id) == 28,
    bytearray.length(p.base.asset_name) <= 32,
    bytearray.length(p.pool_script_hash) == 28,
    bytearray.length(p.auth_policy) == 28,
    rule.min_depth > 0,
    rule.max_idle > max_age,
    rule.min_change_bps > 0 && rule.min_change_bps <= 10000,
    when rule.dex is {
      Minswap -> p.auth_name == #"4d5350" && p.lp_name != None
      Sundae ->
        p.auth_policy == p.pool_script_hash && p.lp_name == None && bytearray.length(
          p.auth_name,
        ) == 32 && bytearray.starts_with(p.auth_name, #"000de140")
      Rapid ->
        p.auth_name == #"50" && p.auth_policy == p.pool_script_hash && p.lp_name != None
    },
    when p.lp_name is {
      Some(lp) -> bytearray.length(lp) == 32
      None -> True
    },
  }
}

pub fn read(out: Output, rule: Rule, lower: Int) -> Snapshot {
  let p = rule.pool
  expect out.address.payment_credential == Script(p.pool_script_hash)
  expect quantity_of(out.value, p.auth_policy, p.auth_name) == 1
  expect InlineDatum(data) = out.datum
  let coin = lovelace_of(out.value)
  let balance = quantity_of(out.value, p.base.policy_id, p.base.asset_name)
  let (tokens, lovelace) = when rule.dex is {
    Minswap -> {
      expect Some(lp) = p.lp_name
      expect quantity_of(out.value, p.auth_policy, lp) > 0
      expect d: PoolDatum = data
      expect d.asset_a == ada && d.asset_b == p.base
      (d.reserve_b, d.reserve_a)
    }
    Sundae -> {
      expect d: SundaeDatum = data
      expect p.auth_name == bytearray.concat(#"000de140", d.identifier)
      expect d.assets == (("", ""), (p.base.policy_id, p.base.asset_name))
      expect d.circulating > 0 && d.fees >= 0 && d.market_open <= lower
      (balance, coin - d.fees)
    }
    Rapid -> {
      expect d: RapidDatum = data
      expect
        d.policy_a == "" && d.name_a == "" && d.policy_b == p.base.policy_id && d.name_b == p.base.asset_name
      expect
        Some(d.shares) == p.lp_name && quantity_of(
          out.value,
          p.auth_policy,
          d.shares,
        ) > 0
      expect d.treasury_a >= 0 && d.treasury_b >= 0 && d.basis > 0
      (balance - d.treasury_b, coin - 2000000 - d.treasury_a)
    }
  }
  expect tokens > 0 && tokens <= balance && lovelace > 0 && lovelace <= coin
  Snapshot { tokens, lovelace, changed_after: 0 }
}
