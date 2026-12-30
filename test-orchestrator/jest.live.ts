import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { jestRoot as root } from "./fixtures/jest-replay.ts";
import { jestAdapter } from "./jest.ts";
import { parseCoverageDump } from "./json-report.ts";

// Live check of the Jest spawn. Run with `npm run test:live`; never part of `npm test` or CI.
const skip = existsSync(join(root, "node_modules", "jest")) ? false : "fixture app has no node_modules/jest; run `npm install` in test-orchestrator/fixtures/jest-app";
const env = { ...process.env };
const names = (coverage: { id: string; functions: string[] }[]) => Object.fromEntries(coverage.map((c) => [c.id, [...c.functions].sort()]));

test("real Jest with coverage gives the recording's failing names and function sets", { skip }, async () => {
  // Arrange: the recorded run is the expected answer.
  const recorded = parseCoverageDump(readFileSync(join(import.meta.dirname, "fixtures", "jest-coverage.json"), "utf8"));

  // Act: a full run of the cart spec with coverage.
  const live = await jestAdapter().run({ root, tests: ["cart.spec.js"], env, controls: defaultControls, coverage: true });

  // Assert: the planted failure and the same function sets, so a broken wrapper or setup file cannot pass.
  assert.deepEqual(live.results.filter((r) => r.status === "failed").map((r) => r.name), ["cart a one item cart totals that item"]);
  assert.ok(recorded.length > 0);
  assert.deepEqual(names(live.coverage ?? []), names(recorded));
});

test("controls.spec.js passes on two real runs: clock, seed, random, zone and locale are pinned", { skip }, async () => {
  // Act
  const runs = [await jestAdapter().run({ root, tests: ["controls.spec.js"], env, controls: defaultControls }), await jestAdapter().run({ root, tests: ["controls.spec.js"], env, controls: defaultControls })];

  // Assert: all four tests pass both times.
  for (const run of runs) assert.deepEqual(run.results.map((r) => r.status), ["passed", "passed", "passed", "passed"]);
});

test("the real Jest lists the fixture app's spec files", { skip }, async () => {
  const { listSpecs } = jestAdapter();
  assert.ok(listSpecs, "listSpecs is missing");
  // Act
  const specs = await listSpecs(root, env);

  // Assert: the spec files on disk, relative to the root.
  assert.deepEqual([...specs].sort(), ["cart.spec.js", "controls.spec.js", "fake-timers.spec.js"]);
});

test("fake-timers.spec.js passes: a spec's own fake clock is not overridden by the pin", { skip }, async () => {
  // Act: the spec turns fake timers on at its top level and sets 2030-06-15.
  const run = await jestAdapter().run({ root, tests: ["fake-timers.spec.js"], env, controls: defaultControls });

  // Assert: both tests ran and passed, so the spec read 2030 and advanced its own clock.
  assert.deepEqual(run.results.map((r) => r.status), ["passed", "passed"]);
});

test("global-fake-timers.spec.js passes: a config-level fake clock is not overridden by the pin", { skip }, async () => {
  // Act: the subfolder's config fakes timers before the setup file runs; the spec then sets 2030-06-15.
  const run = await jestAdapter().run({ root: join(root, "global-fake-timers"), tests: ["global-fake-timers.spec.js"], env, controls: defaultControls });

  // Assert: both tests ran and passed, so setSystemTime won and the clock advanced.
  assert.deepEqual(run.results.map((r) => r.status), ["passed", "passed"]);
});

// Long enough to pass the command-line budget, so it travels through the argv file. A path that matches no file is harmless.
const padding = Array.from({ length: 200 }, (_, i) => `no-such-package-with-a-long-name-${i}/src/features/some-deeply-nested-feature-folder/missing-spec-${i}.spec.js`);

test("a long list runs the same results as the short list", { skip }, async () => {
  // Arrange: the short-list run is the expected answer.
  const short = await jestAdapter().run({ root, tests: ["cart.spec.js"], env, controls: defaultControls });

  // Act: the padded list cannot fit on the command line, so it is replayed from an argv file.
  const long = await jestAdapter().run({ root, tests: [...padding, "cart.spec.js"], env, controls: defaultControls });

  // Assert: the same tests with the same outcomes, and the planted failure is still found.
  const outcomes = (run: typeof short) => run.results.map((r) => `${r.name}:${r.status}`).sort();
  assert.ok(short.results.length > 0);
  assert.deepEqual(outcomes(long), outcomes(short));
  assert.deepEqual(long.results.filter((r) => r.status === "failed").map((r) => r.name), ["cart a one item cart totals that item"]);
});

const projectsRoot = join(import.meta.dirname, "fixtures", "projects-app");
const skipProjects = existsSync(join(projectsRoot, "node_modules", "jest")) ? false : "projects app has no node_modules/jest; run `npm install` in test-orchestrator/fixtures/projects-app";

test("a long list narrows a projects config to the named spec, like the short list", { skip: skipProjects }, async () => {
  // Arrange: the short list names the project a spec; its run is the expected answer.
  const short = await jestAdapter().run({ root: projectsRoot, tests: ["a/a.jest.js"], env, controls: defaultControls });

  // Act: the padded list cannot fit on the command line, and the repo splits its tests into projects a and b.
  const long = await jestAdapter().run({ root: projectsRoot, tests: [...padding, "a/a.jest.js"], env, controls: defaultControls });

  // Assert: the same outcomes, and no test from project b ran.
  const ran = (run: typeof short) => run.results.filter((r) => r.status !== "skipped").map((r) => `${r.name}:${r.status}`).sort();
  assert.equal(ran(short).length, 2);
  assert.deepEqual(ran(long), ran(short));
  assert.ok(!long.results.some((r) => r.name.includes("b project") && r.status !== "skipped"));
});

test("the orchestrator setup file runs in every Jest project, inline or string entry", { skip: skipProjects }, async () => {
  // Arrange: project a is an inline entry and project b a string entry; each has a spec that asserts the pinned clock.
  // Act: run both clock specs through the adapter, which adds our setup files to every project.
  const run = await jestAdapter().run({ root: projectsRoot, tests: ["a/clock.jest.js", "b/clock.jest.js"], env: { ...process.env }, controls: defaultControls });

  // Assert: both ran and passed; they fail when the setup file did not reach their project.
  assert.deepEqual(run.results.map((r) => `${r.name}:${r.status}`).sort(), ["a project jest clock is pinned:passed", "b project jest clock is pinned:passed"]);
});
