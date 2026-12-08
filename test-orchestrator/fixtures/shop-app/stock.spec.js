import { describe, expect, test } from "vitest";
import { inStock } from "./stock.js";

describe("stock", () => {
  test("an item with stock is in stock", () => {
    expect(inStock("sku-1")).toBe(true);
  });

  test("a sold-out or unknown item is not in stock", () => {
    expect(inStock("sku-2")).toBe(false);
    expect(inStock("sku-9")).toBe(false);
  });
});
