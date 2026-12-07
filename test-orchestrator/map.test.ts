import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { buildMap, dropSpecs, loadMap, mergeMap, saveMap } from "./map.ts";
import type { TestCoverage } from "./types.ts";

let dataDir: string;
beforeEach(async () => {
  dataDir = join(await mkdtemp(join(tmpdir(), "test-map-")), "data");
});
afterEach(async () => {
  await rm(join(dataDir, ".."), { recursive: true, force: true });
});

const ranges = [
  { file: "cart.js", name: "applyDiscount", start: 2, end: 4 },
  { file: "cart.js", name: "shippingFee", start: 5, end: 7 },
  { file: "user.js", name: "login", start: 1, end: 3 },
];
const coverage: TestCoverage[] = [
  { id: "cart.spec.js > discount", file: "cart.spec.js", line: 13, functions: ["cart.js#applyDiscount"] },
  { id: "user.spec.js > login", file: "user.spec.js", line: 4, functions: ["user.js#login"] },
];

test("dropping a spec removes only its tests, so a renamed test does not linger beside its fresh entry", () => {
  // Arrange: the map knows "discount"; the spec was re-run whole and the test is now called "discount v2".
  const map = buildMap(coverage, ranges);

  // Act
  const merged = mergeMap(dropSpecs(map, ["cart.spec.js"]), [{ id: "cart.spec.js > discount v2", file: "cart.spec.js", line: 14, functions: ["cart.js#applyDiscount"] }], []);

  // Assert
  assert.deepEqual(Object.keys(merged.tests), ["user.spec.js > login", "cart.spec.js > discount v2"]);
});

test("a built map saved to the data dir loads back identical, creating the dir on the way", async () => {
  const map = buildMap(coverage, ranges);

  await saveMap(dataDir, map);
  const loaded = await loadMap(dataDir);

  assert.deepEqual(loaded, { map });
  assert.equal(JSON.parse(await readFile(join(dataDir, "test-map.json"), "utf8")).version, 1);
  assert.deepEqual(map.tests["cart.spec.js > discount"], { line: 13, functions: ["cart.js#applyDiscount"] });
  assert.deepEqual(map.functions["cart.js#shippingFee"], { file: "cart.js", name: "shippingFee", start: 5, end: 7 });
});

test("a missing, corrupt or wrong-version file loads as no map, with a reason", async () => {
  const missing = await loadMap(dataDir);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "test-map.json"), "{ not json");
  const corrupt = await loadMap(dataDir);
  await writeFile(join(dataDir, "test-map.json"), JSON.stringify({ version: 2, tests: {}, functions: {} }));
  const wrong = await loadMap(dataDir);

  for (const [result, word] of [[missing, /missing/i], [corrupt, /corrupt/i], [wrong, /version/i]] as const) {
    assert.ok("reason" in result && !("map" in result));
    assert.match(result.reason, word);
  }
});

test("merging fresh coverage replaces only the tests that ran and refreshes ranges of touched files", () => {
  const map = buildMap(coverage, ranges);
  const fresh: TestCoverage[] = [
    { id: "cart.spec.js > discount", file: "cart.spec.js", line: 20, functions: ["cart.js#shippingFee"] },
  ];

  const merged = mergeMap(map, fresh, [{ file: "cart.js", name: "shippingFee", start: 9, end: 11 }]);

  assert.deepEqual(merged.tests["cart.spec.js > discount"], { line: 20, functions: ["cart.js#shippingFee"] });
  assert.deepEqual(merged.tests["user.spec.js > login"], map.tests["user.spec.js > login"]);
  assert.equal(merged.functions["cart.js#shippingFee"].start, 9);
  assert.equal(merged.functions["cart.js#applyDiscount"], undefined); // cart.js ranges were refreshed
  assert.deepEqual(merged.functions["user.js#login"], map.functions["user.js#login"]);
});

test("a map entry written before layers existed loads with no layer, which reads as unit, and a stored layer is kept", async () => {
  // Arrange: an old map file with no layer on its entry, and a rebuilt entry that records e2e.
  await mkdir(dataDir, { recursive: true });
  const old = { version: 1, tests: { "a.spec.js > old": { line: 2, functions: ["a.js#x"] } }, functions: {} };
  await writeFile(join(dataDir, "test-map.json"), JSON.stringify(old));

  // Act
  const loaded = await loadMap(dataDir);
  const built = buildMap([{ id: "e.js > new", file: "e.js", line: 1, functions: [], layer: "e2e" }], []);

  // Assert
  assert.ok("map" in loaded);
  // Readers treat a missing layer as unit (`layer ?? "unit"`), so the file is left as written.
  assert.equal(loaded.map.tests["a.spec.js > old"].layer, undefined);
  assert.equal(built.tests["e.js > new"].layer, "e2e");
});

test("the layer of a test's coverage is kept in its map entry, and an entry without one has none", () => {
  // Arrange: one e2e test and one test whose coverage names no layer (as maps written before layers did).
  const mixed: TestCoverage[] = [
    { id: "e2e/checkout.spec.ts > pays", file: "e2e/checkout.spec.ts", line: 3, functions: ["cart.js#applyDiscount"], layer: "e2e" },
    { id: "user.spec.js > login", file: "user.spec.js", line: 4, functions: ["user.js#login"] },
  ];

  // Act
  const built = buildMap(mixed, ranges);
  const merged = mergeMap(buildMap([], []), mixed, ranges);

  // Assert: buildMap and mergeMap both record the layer; no layer means no key.
  for (const map of [built, merged]) {
    assert.deepEqual(map.tests["e2e/checkout.spec.ts > pays"], { line: 3, functions: ["cart.js#applyDiscount"], layer: "e2e" });
    assert.deepEqual(map.tests["user.spec.js > login"], { line: 4, functions: ["user.js#login"] });
  }
});
