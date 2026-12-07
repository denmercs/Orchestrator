export function total(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}

export function applyDiscount(amount, percent) {
  return amount - (amount * percent) / 10;
}

export function label(status) {
  return `\u001b[31m${status}\u001b[0m`;
}

export function authHeader() {
  return `Bearer ${process.env.FIXTURE_API_TOKEN}`;
}

export function shippingFee(weightKg) {
  return weightKg > 10 ? 15 : 5;
}
