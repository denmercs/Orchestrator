import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, fakeGit, replay, root, tempDataDir } from "./fixtures/replay.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Platform, RunRequest, RunnerAdapter } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

// A fake e2e adapter that records what it was asked and returns the given notTested list.
function fakeE2e(platforms: Platform[] | undefined, notTested: { platform: Platform; reason: string }[] = []) {
  const requests: RunRequest[] = [];
  const adapter: RunnerAdapter = {
    name: "fake-e2e",
    layer: "e2e",
    ...(platforms && { platforms }),
    detect: async () => true,
    run: async (request) => {
      requests.push(request);
      return { results: [], notTested };
    },
  };
  return { adapter, requests };
}

const unit = () => vitestAdapter({ spawn: replay });
const build = (...adapters: RunnerAdapter[]) => createOrchestrator({ root, adapters, env, dataDir: tempDataDir(), git: fakeGit() });

test("a requested platform the ios adapter cannot run prints NOT TESTED with its reason, and the unit results are untouched", async () => {
  // Arrange: unit replay (3 pass, 3 fail) plus an ios adapter that has no device.
  const ios = fakeE2e(["ios"], [{ platform: "ios", reason: "no device" }]);

  // Act
  const summary = await build(unit(), ios.adapter).testChanges({ platforms: ["ios"] });

  // Assert: the line prints, the platform ran only its own request, and only the unit tests count.
  assert.ok(summary.text.split("\n").includes("NOT TESTED ios: no device"));
  assert.deepEqual(summary.notTested, [{ platform: "ios", reason: "no device" }]);
  assert.deepEqual(ios.requests.map((r) => r.platforms), [["ios"]]);
  assert.equal(summary.passed, 3);
  assert.equal(summary.total, 6);
});

test("a platform nothing declares prints NOT TESTED no runner, and an adapter for another platform is not called", async () => {
  // Arrange: a web adapter only.
  const web = fakeE2e(["web"]);

  // Act
  const summary = await build(unit(), web.adapter).testChanges({ platforms: ["android"] });

  // Assert
  assert.ok(summary.text.split("\n").includes("NOT TESTED android: no runner"));
  assert.equal(web.requests.length, 0);
  assert.equal(summary.passed, 3);
});

test("the web adapter is not called when only ios is requested", async () => {
  // Arrange
  const web = fakeE2e(["web"]);

  // Act
  await build(unit(), web.adapter).testChanges({ platforms: ["ios"] });

  // Assert
  assert.equal(web.requests.length, 0);
});

test("an adapter without platforms is skipped for ios and runs when platforms is absent, with no NOT TESTED line", async () => {
  // Arrange: fresh fakes per orchestrator.
  const skipped = fakeE2e(undefined);
  const ran = fakeE2e(undefined);

  // Act
  await build(unit(), skipped.adapter).testChanges({ platforms: ["ios"] });
  const summary = await build(unit(), ran.adapter).testChanges();

  // Assert
  assert.equal(skipped.requests.length, 0);
  assert.equal(ran.requests.length, 1);
  assert.deepEqual(summary.notTested, []);
  assert.ok(!summary.text.includes("NOT TESTED"));
});

test("NOT TESTED lines follow request order, one per platform, and the first reason wins", async () => {
  // Arrange: two ios adapters with different reasons.
  const first = fakeE2e(["ios"], [{ platform: "ios", reason: "no device" }]);
  const second = fakeE2e(["ios"], [{ platform: "ios", reason: "no simulator" }]);

  // Act
  const summary = await build(unit(), first.adapter, second.adapter).testChanges({ platforms: ["android", "ios", "ios"] });

  // Assert
  assert.deepEqual(summary.text.split("\n").filter((l) => l.startsWith("NOT TESTED")), ["NOT TESTED android: no runner", "NOT TESTED ios: no device"]);
});

test("an adapter gets only the requested platforms it declares", async () => {
  // Arrange: an adapter that declares web and ios.
  const both = fakeE2e(["web", "ios"]);

  // Act
  await build(unit(), both.adapter).testChanges({ platforms: ["ios", "android"] });

  // Assert
  assert.deepEqual(both.requests.map((r) => r.platforms), [["ios"]]);
});

test("scope unit with ios prints NOT TESTED ios: scope unit", async () => {
  // Arrange
  const ios = fakeE2e(["ios"]);

  // Act
  const summary = await build(unit(), ios.adapter).testChanges({ scope: "unit", platforms: ["ios"] });

  // Assert: the e2e adapter is out of scope, so it never ran.
  assert.ok(summary.text.split("\n").includes("NOT TESTED ios: scope unit"));
  assert.equal(ios.requests.length, 0);
});

test("a platform name no one defined is a config error", async () => {
  // Act and assert
  await assert.rejects(
    build(unit()).testChanges({ platforms: ["windows" as Platform] }),
    (error) => error instanceof OrchestratorConfigError && /unknown platform: windows/.test(error.message),
  );
});

const tvosRoot = resolve(import.meta.dirname, "fixtures/tvos-app");
const buildAt = (at: string, ...adapters: RunnerAdapter[]) => createOrchestrator({ root: at, adapters, env, dataDir: tempDataDir(), git: fakeGit() });
// A fake unit adapter that passes three tests wherever it is rooted.
const fakeUnit = (): RunnerAdapter => ({
  name: "fake-unit",
  layer: "unit",
  detect: async () => true,
  run: async () => ({ results: ["a", "b", "c"].map((name) => ({ file: "a.test.ts", line: 1, name, status: "passed" as const, durationMs: 1 })) }),
});
const TVOS_LINE = "NOT TESTED tvos: no supported runner";

test("a repo with a tvOS target prints NOT TESTED tvos: no supported runner and adds no tvos test to the counts", async () => {
  // Act: a tvOS repo with only a unit adapter.
  const summary = await buildAt(tvosRoot, fakeUnit()).testChanges();

  // Assert: the line prints, the structured entry is there, and the unit pass count is unchanged.
  assert.ok(summary.text.split("\n").includes(TVOS_LINE));
  assert.deepEqual(summary.notTested, [{ platform: "tvos", reason: "no supported runner" }]);
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 3);
});

test("requesting tvos on a repo without a tvOS target gives the same reason", async () => {
  // Act
  const summary = await build(unit()).testChanges({ platforms: ["tvos"] });

  // Assert
  assert.ok(summary.text.split("\n").includes(TVOS_LINE));
  assert.deepEqual(summary.notTested, [{ platform: "tvos", reason: "no supported runner" }]);
  assert.equal(summary.passed, 3);
});

test("a repo without a tvOS target and no tvos request prints no tvos line", async () => {
  // Act
  const summary = await build(unit()).testChanges();

  // Assert
  assert.ok(!summary.text.includes("tvos"));
  assert.deepEqual(summary.notTested, []);
});

test("a repo with a tvOS target and no detected runner is still a config error", async () => {
  // Act and assert: the implicit tvOS line must not hide the missing-runner error.
  await assert.rejects(
    buildAt(tvosRoot).testChanges(),
    (error) => error instanceof OrchestratorConfigError && /no test runner detected/.test(error.message),
  );
});

test("a tvos not-tested reported by an adapter is not duplicated", async () => {
  // Arrange: an adapter that already reports tvos.
  const adapter = fakeE2e(["tvos"], [{ platform: "tvos", reason: "no simulator" }]);

  // Act
  const summary = await buildAt(tvosRoot, fakeUnit(), adapter.adapter).testChanges();

  // Assert
  assert.deepEqual(summary.notTested, [{ platform: "tvos", reason: "no simulator" }]);
  assert.equal(summary.text.split("\n").filter((l) => l.startsWith("NOT TESTED tvos")).length, 1);
});
