import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
