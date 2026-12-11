use aiken/builtin
use cardano/address
use cardano/assets.{zero}
use cardano/transaction.{Input, NoDatum, Output, OutputReference}

pub const test_policy_id =
  #"00000000000000000000000000000000000000000000000000000000"

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      // A minimal payment address backed by a dummy verification-key hash.
      address: address.from_verification_key(
        #"00000000000000000000000000000000000000000000000000000000",
      ),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// Produce three independent 16-bit test inputs, including replayable shrink choices.
pub fn test_words(random: PRNG) -> Option<(PRNG, (Int, Int, Int))> {
  when random is {
    Seeded { seed, choices } -> {
      let sample = builtin.slice_bytearray(0, 6, seed)
      let next = Seeded {
        seed: builtin.blake2b_256(seed),
        choices: builtin.append_bytearray(sample, choices),
      }
      Some((next, decode_words(sample)))
    }
    Replayed { choices, cursor } ->
      if cursor < 6 {
        None
      } else {
        let offset = cursor - 6
        let sample = builtin.slice_bytearray(offset, 6, choices)
        Some((Replayed { choices, cursor: offset }, decode_words(sample)))
      }
  }
}

fn decode_words(bytes: ByteArray) -> (Int, Int, Int) {
  (
    builtin.bytearray_to_integer(True, builtin.slice_bytearray(0, 2, bytes)),
    builtin.bytearray_to_integer(True, builtin.slice_bytearray(2, 2, bytes)),
    builtin.bytearray_to_integer(True, builtin.slice_bytearray(4, 2, bytes)),
  )
}
