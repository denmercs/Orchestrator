import assert from "node:assert/strict";
import { test } from "node:test";
import { ownersOf, routeFilters } from "./route.ts";

const lists = [
  { name: "vitest", files: ["a.spec.js", "c.spec.js"] },
  { name: "jest", files: ["b.test.js", "c.spec.js"] },
];

test("ownersOf: each file goes to the runner that lists it, the first list wins an overlap and it is named", () => {
  // Arrange and act: c.spec.js is listed by both runners
  const { owner, overlap } = ownersOf(lists);

  // Assert: single-listed files keep their runner; the shared one goes to the first list
  assert.equal(owner("a.spec.js"), "vitest");
  assert.equal(owner("b.test.js"), "jest");
  assert.equal(owner("c.spec.js"), "vitest");
  assert.deepEqual(overlap, ["c.spec.js"]);
  // A file nobody lists has no owner
  assert.equal(owner("x.js"), undefined);
});

test("routeFilters: splits file and file:line filters by owner and reports unowned files", () => {
  // Arrange: "a.spec.js:3" has a line, "b.test.js" has none, "x.js:1" has no owner
  const { owner } = ownersOf(lists);

  // Act
  const routed = routeFilters(["a.spec.js:3", "b.test.js", "x.js:1"], owner);

  // Assert: each filter keeps its line and goes to its owner; the unowned file is reported
  assert.deepEqual(routed.byRunner, { vitest: ["a.spec.js:3"], jest: ["b.test.js"] });
  assert.deepEqual(routed.unowned, ["x.js"]);
});

test("routeFilters: only the last :digits is a line, so a colon inside a path stays in the file", () => {
  // Arrange: a file whose path holds a colon
  const owner = (file: string) => (file === "dir:odd/a.spec.js" ? "vitest" : undefined);

  // Act
  const routed = routeFilters(["dir:odd/a.spec.js:12"], owner);

  // Assert: the path is looked up whole, the line stays on the filter
  assert.deepEqual(routed.byRunner, { vitest: ["dir:odd/a.spec.js:12"] });
  assert.deepEqual(routed.unowned, []);
});
