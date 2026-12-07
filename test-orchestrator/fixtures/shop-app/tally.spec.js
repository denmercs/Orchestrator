import { describe, expect, test } from "vitest";
import { addItem, isEmpty, removeItem } from "./tally.js";

describe("tally", () => {
  test("adds one by default", () => {
    expect(addItem(2)).toBe(3);
  });

  test("adds a quantity", () => {
    expect(addItem(2, 3)).toBe(5);
  });

  test("removes one by default", () => {
    expect(removeItem(2)).toBe(1);
  });

  test("never goes below zero", () => {
    expect(removeItem(1, 5)).toBe(0);
  });

  test("an empty tally is empty", () => {
    expect(isEmpty(0)).toBe(true);
  });

  test("a filled tally is not empty", () => {
    expect(isEmpty(1)).toBe(false);
  });
});
