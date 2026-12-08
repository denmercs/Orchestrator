const { applyDiscount, total } = require("./cart.js");

describe("cart", () => {
  test("totals line items", () => {
    expect(total([{ price: 5, qty: 2 }, { price: 1, qty: 3 }])).toBe(13);
  });

  test("an empty cart totals zero", () => {
    expect(total([])).toBe(0);
  });

  test("applies a ten percent discount", () => {
    expect(applyDiscount(200, 10)).toBe(180);
  });

  test("a one item cart totals that item", () => {
    expect(total([{ price: 1, qty: 1 }])).toBe(2);
  });

  test("free items cost nothing", () => {
    expect(total([{ price: 0, qty: 4 }])).toBe(0);
  });
});
