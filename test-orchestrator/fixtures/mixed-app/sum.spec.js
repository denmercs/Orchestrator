import { createRequire } from "node:module";
import { expect, test } from "vitest";

const { add } = createRequire(import.meta.url)("./sum.js");

test("vitest adds", () => {
  expect(add(1, 2)).toBe(3);
});
