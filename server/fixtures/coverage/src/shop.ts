// Shop helpers

export function total(prices: number[]): number {
  // sum them up
  return prices.reduce((a, b) => a + b, 0);
}

/*
 * Discounts apply per item.
 */
export function discount(prices: number[], rate: number): number[] {
  const scale = 1 - rate;
  const round = (p: number) => {
    return Math.round(p * 100) / 100;
  };
  return prices.map((p) => p * scale);
}

export const TAX = 0.2;
