import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { buildMap, loadMap, mergeMap, saveMap } from "./map.ts";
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

test("a full-run merge drops tests that no longer exist; a partial merge keeps them", () => {
  const map = buildMap(coverage, ranges);
  const fresh = [coverage[0]];

  const partial = mergeMap(map, fresh, []);
  const full = mergeMap(map, fresh, [], { full: true });

  assert.deepEqual(Object.keys(partial.tests).sort(), ["cart.spec.js > discount", "user.spec.js > login"]);
  assert.deepEqual(Object.keys(full.tests), ["cart.spec.js > discount"]);
});
