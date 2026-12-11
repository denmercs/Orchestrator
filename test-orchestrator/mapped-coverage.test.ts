import assert from "node:assert/strict";
import { test } from "node:test";
import { shopRoot } from "./fixtures/replay.ts";
import { resolveMappedLines } from "./mapped-coverage.ts";

test("a mapped line folds into the named function that holds it and the lines field is dropped", () => {
  // Arrange: price.js line 3 is inside formatPrice.
  const coverage = { functions: [], lines: ["price.js:3"] };

  // Act
  const resolved = resolveMappedLines(coverage, shopRoot);

  // Assert
  assert.deepEqual(resolved.functions, ["price.js#formatPrice"]);
  assert.equal("lines" in resolved, false);
});

test("a line outside any function and an unreadable file are dropped, and existing functions are kept", () => {
  // Arrange: line 1 of price.js is a comment; nothing.js does not exist.
  const coverage = { functions: ["app.js#render"], lines: ["price.js:1", "nothing.js:2", "price.js:3"] };

  // Act
  const resolved = resolveMappedLines(coverage, shopRoot);

  // Assert
  assert.deepEqual(resolved.functions, ["app.js#render", "price.js#formatPrice"]);
});

test("the folded functions come back sorted, whatever order they arrived in", () => {
  // Arrange: an existing function that sorts after the mapped one.
  const coverage = { functions: ["stock.js#inStock"], lines: ["price.js:3"] };

  // Act
  const resolved = resolveMappedLines(coverage, shopRoot);

  // Assert
  assert.deepEqual(resolved.functions, ["price.js#formatPrice", "stock.js#inStock"]);
});

test("resolveMappedLines and parseCoverageDump keep a dump line's blocks", async () => {
  const { parseCoverageDump } = await import("./json-report.ts");
  const [entry] = parseCoverageDump(JSON.stringify({ id: "a > b", file: "a", line: 1, functions: [], lines: [], blocks: ["x.js:3-4"] }));
  assert.deepEqual(entry.blocks, ["x.js:3-4"]);
  assert.deepEqual(resolveMappedLines(entry, ".").blocks, ["x.js:3-4"]);
});
