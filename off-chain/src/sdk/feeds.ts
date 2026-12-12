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

for (const feed of Object.values(feeds)) Object.freeze(feed);
Object.freeze(feeds);

export type Pair = keyof typeof feeds;
export type Feed = typeof feeds[Pair];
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
