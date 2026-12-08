function total(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}

function applyDiscount(amount, percent) {
  return amount - (amount * percent) / 100;
}

function label(status) {
  return `\u001b[31m${status}\u001b[0m`;
}

function authHeader() {
  return `Bearer ${process.env.FIXTURE_API_TOKEN}`;
}

function shippingFee(weightKg) {
  return weightKg > 10 ? 15 : 5;
}
module.exports = { total, applyDiscount, label, authHeader, shippingFee };
