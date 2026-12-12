import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { shopRoot } from "./fixtures/replay.ts";
import { hitsOf } from "./coverage-map.mjs";

const fn = (functionName: string, count: number) => ({ functionName, ranges: [{ startOffset: 0, endOffset: 10, count }] });

test("only called, named functions of scripts that are repo files give file#name hits", () => {
  // Arrange: a dev-server URL for a repo file, a file: URL in the root, and three scripts that must not count.
  const scripts = [
    { url: "http://localhost:4173/price.js", functions: [fn("formatPrice", 2), fn("", 1), fn("neverCalled", 0)] },
    { url: pathToFileURL(`${shopRoot}/app.js`).href, functions: [fn("render", 1)] },
    { url: pathToFileURL(`${shopRoot}/node_modules/dep/index.js`).href, functions: [fn("dep", 1)] },
    { url: "http://localhost:4173/node_modules/dep/index.js", functions: [fn("dep", 1)] },
    { url: pathToFileURL(`${shopRoot}/../outside.js`).href, functions: [fn("outside", 1)] },
  ];

  // Act
  const hits = hitsOf(scripts, { root: shopRoot.replaceAll("\\", "/") });

  // Assert
  assert.deepEqual([...hits.functions].sort(), ["app.js#render", "price.js#formatPrice"]);
});

// The committed minified bundle of app.js + price.js; its formatPrice is the minified `function e`.
const bundleDir = join(shopRoot, "dist");
const bundle = readFileSync(join(bundleDir, "app.js"), "utf8");
const mapText = readFileSync(join(bundleDir, "app.js.map"), "utf8");
const formatPriceStart = bundle.indexOf("function e(");
const calledFormatPrice = { functionName: "e", ranges: [{ startOffset: formatPriceStart, endOffset: formatPriceStart + 40, count: 1 }] };
const root = shopRoot.replaceAll("\\", "/");

test("a bundle with an external source map gives original price.js lines, never dist/app.js", () => {
  // Arrange: the bundle served from /dist, its map loaded by the caller; formatPrice is the one called function.
  const script = { url: "http://localhost:4173/dist/app.js", source: bundle, functions: [calledFormatPrice] };

  // Act
  const hits = hitsOf([script], { root, sourceMapOf: () => JSON.parse(mapText) });

  // Assert: the minified name `e` and the bundle path never leak; the original line does.
  assert.deepEqual(hits.lines, ["price.js:2"]);
  assert.deepEqual(hits.functions, []);
});

test("a bundle with the same source map inlined as a data: URL maps the same way", () => {
  // Arrange: no loader, the map travels inside the script source.
  const inline = Buffer.from(mapText).toString("base64");
  const source = bundle.replace(/\/\/# sourceMappingURL=.*/, `//# sourceMappingURL=data:application/json;base64,${inline}`);
  const script = { url: "http://localhost:4173/dist/app.js", source, functions: [calledFormatPrice] };

  // Act
  const hits = hitsOf([script], { root });

  // Assert
  assert.deepEqual(hits.lines, ["price.js:2"]);
  assert.deepEqual(hits.functions, []);
});

test("map sources outside the repo or in node_modules are dropped", () => {
  // Arrange: a map whose only source is a dependency.
  const payload = { ...JSON.parse(mapText), sources: ["../node_modules/dep/index.js", "../../outside.js"] };
  const script = { url: "http://localhost:4173/dist/app.js", source: bundle, functions: [calledFormatPrice] };

  // Act
  const hits = hitsOf([script], { root, sourceMapOf: () => payload });

  // Assert
  assert.deepEqual(hits, { functions: [], lines: [], blocks: [] });
});
