import assert from "node:assert/strict";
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
