import { describe, expect, test } from "vitest";
import { formatPrice } from "./price.js";

describe("price", () => {
  test("formats cents as dollars", () => {
    expect(formatPrice(1999)).toBe("$19.99");
  });
});
