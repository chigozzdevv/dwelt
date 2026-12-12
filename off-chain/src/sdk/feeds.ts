const defaults = {
  network: "preprod", quoteDecimals: 6, windowMs: 1_800_000, maxStalenessMs: 360_000,
  warmup: 5, scale: "1000000000000", quoteUnit: "lovelace",
} as const;

export const feeds = {
  "tMIN/ADA": {
    ...defaults, pair: "tMIN/ADA", baseDecimals: 0,
    baseUnit: "e16c2dc8ae937e8d3790c7fd7168d7b994621ba14ca11415f39fed724d494e",
    address: "addr_test1wqu544qpttd042jp9v304acqhkucmypd5k3a9el45pam7zckz0jhp",
    policyId: "394ad4015adafaaa412b22faf700bdb98d902da5a3d2e7f5a07bbf0b",
    tokenName: "f9e524c1f215fd93408a393a6dab77096c1ee2cd4e5758b53e79640b",
  },
  "tUSDM/ADA": {
    ...defaults, pair: "tUSDM/ADA", baseDecimals: 6,
    baseUnit: "11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca902140014df10745553444d",
    address: "addr_test1wplx5xscaue58rupm7lk4jaaqejggj5prl6ev7fg3emprysctzd5g",
    policyId: "7e6a1a18ef33438f81dfbf6acbbd0664844a811ff59679288e761192",
    tokenName: "d1eb024fb55be98ec94c8042ee86e0a078c827bc033a9ab33a7c6280",
  },
} as const;

export const compositeFeeds = {
  "USDCx/ADA": {
    ...defaults, pair: "USDCx/ADA", version: "v2", baseDecimals: 6,
    baseUnit: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf665553444378",
    address: "addr_test1wq23axgvkv27r3ypwygh6vxv5kg4967qkyxpn9eljahd29cssv24j",
    policyId: "151e990cb315e1c48171117d30cca59152ebc0b10c19973f976ed517",
    tokenName: "ef16bb30977aa76410a1c076db074809422c147e43a16616a7202593",
  },
  "tMIN/ADA": {
    ...feeds["tMIN/ADA"], version: "v2",
    address: "addr_test1wq5rh3y5p5wc4nfrmx89zas972dswwepz67a68qr535lufgkemeaf",
    policyId: "283bc4940d1d8acd23d98e517605f29b073b2116bddd1c03a469fe25",
    tokenName: "5c085ad8f8e6c2bf73c9923d46043be4f3c0e52a541a9b7bbfc470b4",
  },
  "tUSDM/ADA": {
    ...feeds["tUSDM/ADA"], version: "v2",
    address: "addr_test1wpgxlw0ly0n0xhp927wyrta923ryhs5yswwjrxe0dyhqxpqwukjp3",
    policyId: "506fb9ff23e6f35c25579c41afa554464bc284839d219b2f692e0304",
    tokenName: "46301bee8aecf2b9366dc2b967f0bb35a5958fedb82f6ddbeb35b4ab",
  },
} as const;

for (const registry of [feeds, compositeFeeds]) {
  for (const feed of Object.values(registry)) Object.freeze(feed);
  Object.freeze(registry);
}

export type Feed = typeof feeds[keyof typeof feeds] | typeof compositeFeeds[keyof typeof compositeFeeds];
export type Pair = Feed["pair"];
type Identity = Pick<Feed, "network" | "pair" | "policyId" | "tokenName">;

export type Source = {
  protocol: "minswap-v2" | "sundae-v3" | "wingriders-rapid";
  status: "included" | "outlier" | "thin" | "inactive" | "unpriced" | "eligible" | "disagreement";
  changedAfterMs: number | null;
  depth: string;
};

export type Price = Identity & {
  sources?: Source[];
  observedAtMs: number;
  expiresAtMs: number;
  asOfMs: number;
  output: string;
} & (
  | { status: "live"; price: string; twap: string; effectiveWindowMs: number }
  | { status: "warming" | "stale" | "paused" | "thin" | "suspended"; price: null; twap: null; effectiveWindowMs: null }
);

export type History = Identity & {
  status: "loading" | "empty" | "live" | "stale" | "unavailable";
  fetchedAtMs: number | null;
  points: {
    observedAtMs: number;
    confirmedAtMs: number;
    price: string | null;
    twap: string | null;
    effectiveWindowMs: number | null;
    output: string;
    reservesChanged?: boolean;
    continuityReset: boolean;
    freshnessGapBefore: { fromMs: number; toMs: number } | null;
  }[];
};

export function identity({ network, pair, policyId, tokenName }: Feed): Identity {
  return { network, pair, policyId, tokenName };
}

export function decimalPrice(feed: Feed, twap: string): string {
  if (!/^[1-9]\d{0,77}$/.test(twap)) throw new Error("Invalid Dwelt TWAP");
  const places = feed.scale.length - 1 + feed.quoteDecimals - feed.baseDecimals;
  const raw = twap.padStart(places + 1, "0");
  return (raw.slice(0, -places) + "." + raw.slice(-places)).replace(/\.?0+$/, "");
}

export function checkExpiry(value: Price, now = Date.now()): Price {
  if (value.status !== "live" || now < value.expiresAtMs) return value;
  return { ...value, status: "stale", price: null, twap: null, effectiveWindowMs: null };
}
