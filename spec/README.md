# Protocol specification

[Dwelt's build spec](../dwelt.md) defines the oracle, its keeper and pool source, and the isolated perpetual market.

Run `just build-on-chain` to generate the CIP-57 blueprint at `blueprint/plutus.json`. Clients use it as their binary interface. A change to a validator or transaction must update the corresponding protocol rule in the build spec.
