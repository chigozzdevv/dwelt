use aiken/cbor
use aiken/interval
use cardano/address
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use dwelt.{Feed, preprod_tmin, preprod_tusdm}

fn sample(
  feed: Feed,
  hash: ByteArray,
  datum: ByteArray,
  lower: Int,
) -> Transaction {
  expect Some(data) = cbor.deserialise(datum)
  let state = Input {
    output_reference: OutputReference { transaction_id: hash, output_index: 0 },
    output: Output {
      address: address.from_script(feed.policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(feed.policy, feed.name, 1),
      datum: InlineDatum(data),
      reference_script: None,
    },
  }
  Transaction {
    ..placeholder,
    reference_inputs: [state],
    validity_range: interval.between(lower, lower + 30_000),
  }
}

fn tusdm() {
  sample(
    preprod_tusdm,
    #"9ab09583ef80fa2bbbe824ee141ffcc3b9d53f3cea777faf0630ced6c462ea76",
    #"d8799fd8799f581c11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214490014df10745553444dffd8799f4040ff1b00000177d7472ab31b000001a269bee1981b000001a269c0b6580c1b46e6e31e671673581b00000178094f22441b000000596e0e4a0e9fd8799f1b000001a269bb01681b41363a724448d1c8ffd8799f1b000001a269b2c0201b3517a8db50d55c70ffd8799f1b000001a269aa9e181b2926f84bcd5840d8ffd8799f1b000001a269a2c2601b1d9d820d05c56f30ffffff",
    1797070498000,
  )
}

test reads_tusdm_at_confirmation() {
  let reading = dwelt.read(tusdm(), preprod_tusdm)
  reading.twap == 1614224501427 && reading.effective_window_ms == 1894000
}

test reads_tmin_at_confirmation() {
  let tx = sample(
    preprod_tmin,
    #"f767c6db6e95d553b09dca06e06370366391dab450acbfa358259fa324c1a5d8",
    #"d8799fd8799f581ce16c2dc8ae937e8d3790c7fd7168d7b994621ba14ca11415f39fed72434d494effd8799f4040ff1b00000002bd7090c41b000001a265c79b701b000001a265c970300c1b008a58efb259cc401b00000002bd7090c41b0000005e00d5868d9fd8799f1b000001a265c79b701b008a58efb259cc40ffd8799f1b000001a265bf2b481b00733a17eaef98b8ffd8799f1b000001a265b782581b005e3cf2b28fa828ffd8799f1b000001a265af6ff01b00481ecb0d06dc38ffd8799f1b000001a265a8b1601b0035a3d7fbe886e8ffffff",
    1797003933000,
  )
  let reading = dwelt.read(tx, preprod_tmin)
  reading.twap == 11768511576 && reading.effective_window_ms == 2049000
}

test rejects_wrong_nft() fail {
  dwelt.read(tusdm(), preprod_tmin).twap > 0
}

test rejects_wrong_asset() fail {
  let expected = Feed { ..preprod_tusdm, base: preprod_tmin.base }
  dwelt.read(tusdm(), expected).twap > 0
}

test rejects_duplicate_reference() fail {
  let tx = tusdm()
  expect [ref] = tx.reference_inputs
  let duplicate = Transaction { ..tx, reference_inputs: [ref, ref] }
  dwelt.read(duplicate, preprod_tusdm).twap > 0
}

test rejects_stale_at_expiry() fail {
  let range = interval.between(1797070498000, 1797070807001)
  dwelt.read(Transaction { ..tusdm(), validity_range: range }, preprod_tusdm).twap > 0
}

test rejects_insufficient_confirmations() fail {
  dwelt.read(tusdm(), Feed { ..preprod_tusdm, warmup: 13 }).twap > 0
}

test rejects_missing_history() fail {
  dwelt.read(tusdm(), Feed { ..preprod_tusdm, window_ms: 3_600_000 }).twap > 0
}

test rejects_suspended_usdcx_registration() fail {
  let feed = dwelt.preprod_usdcx_v2
  let tx = sample(
    feed,
    #"aaa7cb5935b30e3b9168d55c0e0c1128359e0cb89a67745eebc34ff0c333741e",
    #"d8799fd8799f581c31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66455553444378ffd8799f4040ff001b000001a26c81d2281b000001a26c83a6e8000000009fd8799f1b000001a26c81d22800ffffff",
    1797116782000,
  )
  dwelt.read(tx, feed).twap > 0
}
