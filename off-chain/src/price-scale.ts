export const PRICE_SCALE = 1_000_000_000_000n;

export function displayPrice(raw: bigint, decimals: number, quoteDecimals = 6) {
  return Number(raw) * 10 ** (decimals - quoteDecimals) / Number(PRICE_SCALE);
}
