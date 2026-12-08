// Planted bug: prices are in cents, so this divides by 10 instead of 100.
export function formatPrice(cents) {
  return `$${(cents / 10).toFixed(2)}`;
}
