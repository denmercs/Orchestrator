import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { shopRoot } from "./fixtures/replay.ts";
import { resolveMappedLines } from "./mapped-coverage.ts";
import { playwrightAdapter } from "./playwright.ts";
import { parseCoverageDump } from "./vitest.ts";

// Live check of the Playwright spawn half. Run with `npm run test:live`; never part of `npm test` or CI.
const installed = existsSync(join(shopRoot, "node_modules", "@playwright", "test"));
const skip = installed ? false : "shop app has no node_modules/@playwright/test; run `npm install` in test-orchestrator/fixtures/shop-app (and `npx playwright install chromium`)";

const recording = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8").replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/"));
const names = (coverage: { id: string; functions: string[] }[]) =>
  Object.fromEntries(coverage.map((c) => [c.id, [...c.functions].sort()]));

async function liveRun() {
  return playwrightAdapter().run({ root: shopRoot, tests: [], env: { ...process.env } as Record<string, string>, controls: defaultControls, coverage: true });
}

test("the real Playwright run on the shop app fails the recorded test and passes the pinned one", { skip }, async () => {
  // Arrange: the recorded report is the expected answer.
  const recorded = await playwrightAdapter({ spawn: async () => ({ report: recording("shop-playwright-report.json") }) }).run({
    root: shopRoot, tests: [], env: {}, controls: defaultControls,
  });

  // Act: a real run through the wrapper config, hook and shim.
  const live = await liveRun();

  // Assert: same failing names, and the browser-environment test passes (TZ, locale, viewport, blocked outside host).
  const failing = (r: { results: { name: string; status: string }[] }) => r.results.filter((t) => t.status === "failed").map((t) => t.name);
  assert.ok(failing(live).length > 0);
  assert.deepEqual(failing(live), failing(recorded));
  assert.equal(live.results.find((t) => t.name === "shop pinned browser environment")?.status, "passed");
  // The console error is recorded for its spec, and the blocked-host abort in the pinned test leaves no entries.
  assert.deepEqual(live.results.find((t) => t.name === "shop logs a console error while passing")?.runtime, [{ kind: "CONSOLE", text: "shop banner failed to load" }]);
  assert.equal(live.results.find((t) => t.name === "shop pinned browser environment")?.runtime, undefined);
});

test("real per-test browser coverage records the same function sets per test as the recording", { skip }, async () => {
  // Arrange
  const recorded = parseCoverageDump(recording("shop-playwright-coverage.json")).map((entry) => resolveMappedLines(entry, shopRoot)); // the recording holds source-mapped `lines`

  // Act
  const live = await liveRun();

  // Assert: same test ids and same functions per id, so a broken shim or hook cannot pass.
  assert.ok(recorded.length > 0);
  assert.deepEqual(names(live.coverage ?? []), names(recorded));
});

// The same shop app with `.ts` specs and a `.ts` config in a package without `"type": "module"`: Playwright loads these through `require`.
const shopCtsRoot = join(import.meta.dirname, "fixtures", "shop-app-cts");
const ctsInstalled = existsSync(join(shopCtsRoot, "node_modules", "@playwright", "test"));
const ctsSkip = ctsInstalled ? false : "shop-app-cts has no node_modules/@playwright/test; run `npm install` in test-orchestrator/fixtures/shop-app-cts (and `npx playwright install chromium`)";

test("TypeScript specs in a CommonJS package still get host blocking and per-test coverage", { skip: ctsSkip }, async () => {
  // Act: a real run on the TS/CommonJS fixture through the wrapper config, hook and shim.
  const live = await playwrightAdapter().run({ root: shopCtsRoot, tests: [], env: { ...process.env } as Record<string, string>, controls: defaultControls, coverage: true });

  // Assert: the pinned test passing proves the outside host was aborted (the hook reached the spec's import).
  assert.equal(live.results.find((t) => t.name === "shop pinned browser environment")?.status, "passed");
  // Coverage has one entry per test, and the price test ran price.js.
  const coverage = names(live.coverage ?? []);
  assert.equal(Object.keys(coverage).length, live.results.length);
  const priceTest = Object.entries(coverage).find(([id]) => id.endsWith("shop shows the formatted price"));
  assert.ok(priceTest?.[1].some((f) => f.startsWith("price.js#")));
});

test("a test that only uses the request fixture still records the server functions it reached", { skip }, async () => {
  // Arrange: a copy of the shop app with one API-only spec (no page), sharing the installed node_modules.
  const copy = mkdtempSync(join(tmpdir(), "shop-api-"));
  try {
    cpSync(shopRoot, copy, { recursive: true, filter: (from) => !/node_modules|test-results/.test(from) });
    symlinkSync(join(shopRoot, "node_modules"), join(copy, "node_modules"), "junction");
    writeFileSync(
      join(copy, "e2e", "api.e2e.js"),
      [
        'import { expect, test } from "@playwright/test";',
        'test("api stock", async ({ request }) => {',
        '  expect((await request.get("/api/stock")).ok()).toBe(true);',
        "});",
        "",
      ].join("\n"),
    );

    // Act
    const live = await playwrightAdapter().run({ root: copy, tests: [], env: { ...process.env } as Record<string, string>, controls: defaultControls, coverage: true });

    // Assert
    const entry = live.coverage?.find((c) => c.id.endsWith("api stock"));
    assert.deepEqual(entry?.functions, ["stock.js#inStock"]);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("the real Playwright lists the shop app's spec files", { skip }, async () => {
  const { listSpecs } = playwrightAdapter();
  assert.ok(listSpecs, "listSpecs is missing");
  // Act
  const specs = await listSpecs(shopRoot, { ...process.env } as Record<string, string>);

  // Assert
  assert.deepEqual(specs, ["e2e/shop.e2e.js"]);
});
