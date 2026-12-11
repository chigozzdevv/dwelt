export const preprodAdaFeed = Object.freeze({
  address: "addr_test1wqquh2r9luk3tyv5ttkx2vtgjywtrm67d35340n3yy7qpdsctquc6",
  policyId: "01cba865ff2d1591945aec653168911cb1ef5e6c691abe71213c00b6",
  tokenName: "4144",
  maxAgeMs: 120_000,
});
export const preprodAdaFirstTransaction = "7fdac3aa85de7aadba8e9973250ea7bccd2dc29ad0adfa60399632bcf4253c4d";

export const preprodFeeds = Object.freeze({
  "ADA/USD": { oracle: preprodAdaFeed, decimals: 6, source: "exchange-spot" },
  "BTC/USD": {
    decimals: 6, source: "exchange-spot",
    oracle: {
      address: "addr_test1wretlm20r9j82skjuj2ugknjea50d6psyc346psuddhxnhgzt75g9",
      policyId: "f2bfed4f19647542d2e495c45a72cf68f6e83026235d061c6b6e69dd",
      tokenName: "4144", maxAgeMs: 120_000,
    },
  },
  "ETH/USD": {
    decimals: 6, source: "exchange-spot",
    oracle: {
      address: "addr_test1wqqfx2x577wdjn30gduxnq50xqal66u7wpy308za6n60jusp3chvg",
      policyId: "009328d4f79cd94e2f437869828f303bfd6b9e7049179c5dd4f4f972",
      tokenName: "4144", maxAgeMs: 120_000,
    },
  },
  "USDCx/USD": {
    decimals: 12, source: "cardano-pool",
    oracle: {
      address: "addr_test1wqkn0w53nut8m567m7u8y3d8rh8q8s55gsgmtrtth6qxlqc74v9jt",
      policyId: "2d37ba919f167dd35edfb87245a71dce03c2944411b58d6bbe806f83",
      tokenName: "4d50", maxAgeMs: 900_000,
    },
  },
  "NIGHT/ADA": {
    decimals: 12, source: "cardano-pool",
    oracle: {
      address: "addr_test1wzvrnj98caxpvms3qqtgrxmq68ueg0l9rsx7q84x3f8qz6s4gzc64",
      policyId: "9839c8a7c74c166e110016819b60d1f9943fe51c0de01ea68a4e016a",
      tokenName: "4d50", maxAgeMs: 600_000,
    },
  },
});
