import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { createOrchestrator } from "./core.ts";
import { env, orchestrator, root, tempDir } from "./fixtures/replay.ts";
import { parseCoverageDump, vitestAdapter } from "./vitest.ts";

// Live check of the spawn half (decision 4). Run with `npm run test:live`; never part of `npm test` or CI.
const installed = existsSync(join(root, "node_modules", "vitest"));

test(
  "the real spawn on the fixture app returns the same failing test names as the recording",
  { skip: installed ? false : "fixture app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/vitest-app" },
  async () => {
    // Arrange: the recorded run is the expected answer.
    const recorded = await orchestrator().testChanges();

    // Act: run the real Vitest with the default adapter (real spawn).
    const live = await createOrchestrator({ root, dataDir: tempDir(), env: { ...process.env, ...env } }).testChanges();

    // Assert: same failing names, so a broken spawn (no report, wrong args) cannot pass.
    assert.ok(live.failures.length > 0);
    assert.deepEqual(live.failures.map((f) => f.name), recorded.failures.map((f) => f.name));
  },
);

const skip = installed ? false : "fixture app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/vitest-app";
const names = (coverage: { id: string; functions: string[] }[]) =>
  Object.fromEntries(coverage.map((c) => [c.id, [...c.functions].sort()]));

test("real per-test coverage on the fixture app records the same function sets per test as the recording", { skip }, async () => {
  // Arrange: the recorded dump is the expected answer.
  const recorded = parseCoverageDump(readFileSync(join(import.meta.dirname, "fixtures", "vitest-coverage.json"), "utf8"));

  // Act: a real full run with coverage through the default adapter.
  const live = await vitestAdapter().run({ root, tests: [], env: { ...process.env, ...env }, controls: defaultControls, coverage: true });

  // Assert: same test ids and same functions per id, so a broken setup file or wrapper config cannot pass.
  assert.ok(recorded.length > 0);
  assert.deepEqual(names(live.coverage ?? []), names(recorded));
});

test("a file:line selection runs only the test that starts on that line", { skip }, async () => {
  // Act: line 13 of cart.spec.js is the discount test.
  const live = await vitestAdapter().run({ root, tests: ["cart.spec.js:13"], env: { ...process.env, ...env }, controls: defaultControls });

  // Assert: exactly that one test ran (whatever its outcome); the rest are reported skipped.
  assert.deepEqual(live.results.filter((r) => r.status !== "skipped").map((r) => r.name), ["cart applies a ten percent discount"]);
});

const determinismRoot = resolve(import.meta.dirname, "fixtures", "determinism-app");
const determinismInstalled = existsSync(join(determinismRoot, "node_modules", "vitest"));
const skipDeterminism = determinismInstalled ? false : "determinism app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/determinism-app";

test("two default runs of the determinism app pass: clock, random, zone and locale are pinned", { skip: skipDeterminism }, async () => {
  // Act: run the real Vitest twice with default controls (each with a fresh map, so both runs run every test).
  const first = await createOrchestrator({ root: determinismRoot, dataDir: tempDir() }).testChanges();
  const second = await createOrchestrator({ root: determinismRoot, dataDir: tempDir() }).testChanges();

  // Assert: every test passes both times, so the app read the same values each run.
  assert.equal(first.total, 6);
  assert.equal(second.total, 6);
  assert.deepEqual([first.failed, second.failed], [0, 0]);
  assert.match(first.text, /Pinned: seed 1 /);
});

test("fake-timers.spec.js passes: a spec's own fake clock is not overridden by the pin", { skip: skipDeterminism }, async () => {
  // Act: the spec turns fake timers on at its top level and sets 2030-06-15.
  const run = await vitestAdapter().run({ root: determinismRoot, tests: ["fake-timers.spec.js"], env: { ...process.env }, controls: defaultControls });

  // Assert: both tests ran and passed, so the spec read 2030 and advanced its own clock.
  assert.deepEqual(run.results.map((r) => r.status), ["passed", "passed"]);
});

test("a different seed fails only the random test", { skip: skipDeterminism }, async () => {
  // Act: replay with seed 42.
  const summary = await createOrchestrator({ root: determinismRoot, dataDir: tempDir() }).testChanges({ controls: { seed: 42 } });

  // Assert: the seed changed random values and nothing else.
  assert.deepEqual(summary.failures.map((f) => f.name), ["random values follow the seed"]);
});

test("the real Vitest lists the fixture app's spec files", { skip }, async () => {
  const { listSpecs } = vitestAdapter();
  assert.ok(listSpecs, "listSpecs is missing");
  // Act
  const specs = await listSpecs(root, { ...process.env, ...env });

  // Assert: the spec files on disk, relative to the root.
  assert.deepEqual([...specs].sort(), ["cart.spec.js"]);
});

// Long enough to pass the command-line budget, so it travels through the argv file. A path that matches no file is harmless.
const padding = Array.from({ length: 200 }, (_, i) => `no-such-package-with-a-long-name-${i}/src/features/some-deeply-nested-feature-folder/missing-spec-${i}.test.js`);

test("a long list runs the same results as the short list", { skip }, async () => {
  // Arrange: the short-list run is the expected answer.
  const short = await vitestAdapter().run({ root, tests: ["cart.spec.js"], env: { ...process.env, ...env }, controls: defaultControls });

  // Act: the padded list cannot fit on the command line, so it is replayed from an argv file.
  const long = await vitestAdapter().run({ root, tests: [...padding, "cart.spec.js"], env: { ...process.env, ...env }, controls: defaultControls });

  // Assert: the same tests with the same outcomes.
  const outcomes = (run: typeof short) => run.results.map((r) => `${r.name}:${r.status}`).sort();
  assert.ok(short.results.length > 0);
  assert.deepEqual(outcomes(long), outcomes(short));
});

const projectsRoot = resolve(import.meta.dirname, "fixtures", "projects-app");
const skipProjects = existsSync(join(projectsRoot, "node_modules", "vitest")) ? false : "projects app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/projects-app";

test("a long list narrows a projects config to the named spec, like the short list", { skip: skipProjects }, async () => {
  // Arrange: the short list names the project a spec; its run is the expected answer.
  const short = await vitestAdapter().run({ root: projectsRoot, tests: ["a/a.vitest.mjs"], env: { ...process.env }, controls: defaultControls });

  // Act: the padded list cannot fit on the command line, and the repo splits its tests into projects a and b.
  const long = await vitestAdapter().run({ root: projectsRoot, tests: [...padding, "a/a.vitest.mjs"], env: { ...process.env }, controls: defaultControls });

  // Assert: the same outcomes, and no test from project b ran.
  const ran = (run: typeof short) => run.results.filter((r) => r.status !== "skipped").map((r) => `${r.name}:${r.status}`).sort();
  assert.equal(ran(short).length, 2);
  assert.deepEqual(ran(long), ran(short));
  assert.ok(!long.results.some((r) => r.name.includes("b project") && r.status !== "skipped"));
});

test("the orchestrator setup file runs in every Vitest project, inline or string entry", { skip: skipProjects }, async () => {
  // Arrange: project a is an inline entry and project b a string entry; each has a spec that asserts the pinned clock.
  // Act: run both clock specs through the adapter, which adds our setup files to every project.
  const run = await vitestAdapter().run({ root: projectsRoot, tests: ["a/clock.vitest.mjs", "b/clock.vitest.mjs"], env: { ...process.env }, controls: defaultControls });

  // Assert: both ran and passed; they fail when the setup file did not reach their project.
  assert.deepEqual(run.results.map((r) => `${r.name}:${r.status}`).sort(), ["a project vitest clock is pinned:passed", "b project vitest clock is pinned:passed"]);
});

const propertyRoot = resolve(import.meta.dirname, "fixtures", "property-app");
const propertyInstalled = existsSync(join(propertyRoot, "node_modules", "fast-check")) && existsSync(join(propertyRoot, "node_modules", "vitest"));
const skipProperty = propertyInstalled ? false : "property app has no node_modules; run `npm install` in test-orchestrator/fixtures/property-app";

test("two runs with seed 7 report the same counterexample and seed 7", { skip: skipProperty }, async () => {
  // Act: run the failing property twice with the same seed.
  const controls = { ...defaultControls, seed: 7 };
  const run = () => vitestAdapter().run({ root: propertyRoot, tests: ["property.spec.js"], env: { ...process.env }, controls });
  const [first, second] = [await run(), await run()];

  // Assert: the property fails both times with the same generated input, and fast-check reports the run's seed.
  const [a, b] = [first.results[0]?.message ?? "", second.results[0]?.message ?? ""];
  assert.deepEqual([first.results[0]?.status, second.results[0]?.status], ["failed", "failed"]);
  assert.match(a, /seed: 7,/);
  const counterexample = /Counterexample: \[\d+\]/;
  assert.match(a, counterexample);
  assert.equal(a.match(counterexample)?.[0], b.match(counterexample)?.[0]);
});
