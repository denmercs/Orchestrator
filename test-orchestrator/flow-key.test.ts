import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createOrchestrator, defaultAdapters } from "./core.ts";
import { saveMap } from "./map.ts";
import { env, fakeGit, replay, root, tempDataDir } from "./fixtures/replay.ts";
import type { Platform, RunRequest, RunnerAdapter } from "./types.ts";
import { maestroAdapter } from "./maestro.ts";
import { vitestAdapter } from "./vitest.ts";

// A fake e2e adapter that returns the given notTested list.
function fakeE2e(notTested: { platform: Platform; reason: string }[]) {
  const adapter: RunnerAdapter = {
    name: "fake-e2e",
    layer: "e2e",
    detect: async () => true,
    run: async () => ({ results: [], notTested }),
  };
  return adapter;
}

const build = (...adapters: RunnerAdapter[]) => createOrchestrator({ root, adapters, env, dataDir: tempDataDir(), git: fakeGit() });

test("an adapter's notTested prints NOT TESTED without platforms in the request, first reason per platform wins", async () => {
  // Arrange: an adapter with no device, reporting the same platform twice.
  const ios = fakeE2e([
    { platform: "ios", reason: "no device" },
    { platform: "ios", reason: "other" },
  ]);

  // Act: no platforms requested.
  const summary = await build(vitestAdapter({ spawn: replay }), ios).testChanges();

  // Assert
  assert.deepEqual(summary.notTested, [{ platform: "ios", reason: "no device" }]);
  assert.ok(summary.text.split("\n").includes("NOT TESTED ios: no device"));
});

// A fake adapter that records each request it is given.
function recording(layer: "unit" | "e2e", selectsByFlowKey = false) {
  const requests: RunRequest[] = [];
  const adapter: RunnerAdapter = {
    name: `fake-${layer}`,
    layer,
    ...(selectsByFlowKey && { selectsByFlowKey }),
    detect: async () => true,
    run: async (request) => {
      requests.push(request);
      return { results: [] };
    },
  };
  return { adapter, requests };
}

// A -U0 diff in a file the root does not hold reads as a module-level change, which selects every test that ran a function of that file.
const diffIn = (file: string) => async () => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1 +1 @@", ""].join("\n");

async function flowRun(diff: (root: string, base?: string) => Promise<string>, flowAdapter?: RunnerAdapter, repo = root) {
  const dataDir = tempDataDir();
  await saveMap(dataDir, {
    version: 1,
    tests: {
      "cart.test.ts > adds a line": { line: 3, functions: ["src/tax.ts#vat"], layer: "unit" },
      "e2e/shop.spec.ts > buys a cart @flow:checkout": { line: 5, functions: ["src/cart.ts#total"], layer: "e2e" },
    },
    functions: {
      "src/tax.ts#vat": { file: "src/tax.ts", name: "vat", start: 1, end: 3 },
      "src/cart.ts#total": { file: "src/cart.ts", name: "total", start: 1, end: 3 },
    },
  });
  const unit = recording("unit");
  const flows = recording("e2e", true);
  await createOrchestrator({ root: repo, adapters: [unit.adapter, flowAdapter ?? flows.adapter], env, dataDir, git: fakeGit(), diff }).testChanges();
  return flows.requests;
}

test("a diff hitting a web test named with a flow key hands the flow adapter the selected and twinned keys", async () => {
  // Arrange and act: the diff is in src/cart.ts, which the checkout web test ran, so that test is selected.
  const requests = await flowRun(diffIn("src/cart.ts"));

  // Assert
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].flows, { selected: ["checkout"], twinned: ["checkout"] });
});

test("a diff hitting only a unit test still calls the flow adapter, with nothing selected, so flows without a twin run", async () => {
  // Arrange and act: the diff is in src/tax.ts, which only the unit test ran, so no e2e test is selected.
  const requests = await flowRun(diffIn("src/tax.ts"));

  // Assert: still called, because a flow without a twin must run on every selected run.
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].flows, { selected: [], twinned: ["checkout"] });
});

test("a full run gives the flow adapter no flows, so it runs them all", async () => {
  // Arrange and act: a README change maps to no function, so the whole suite runs.
  const requests = await flowRun(diffIn("README.md"));

  // Assert
  assert.equal(requests.length, 1);
  assert.equal(requests[0].flows, undefined);
});

test("the real Maestro adapter runs flows without a twin on a unit-only diff and skips twinned flows that were not selected", async () => {
  // Arrange: the real adapter behind a device and a spawn seam that notes which flows it was handed.
  const handed: string[][] = [];
  const adapter = maestroAdapter({ devices: async () => "device-1", spawn: async ({ flows }) => {
    handed.push(flows);
    return "<testsuites></testsuites>";
  } });

  // Act: a diff that selects only the unit test; the seeded map twins checkout.
  await flowRun(diffIn("src/tax.ts"), adapter, join(import.meta.dirname, "fixtures", "maestro-app"));

  // Assert: checkout is twinned and not selected, so it is left out on both platforms; login and settings have no twin, so they run.
  const twinless = [".maestro/login.yaml", ".maestro/settings.yaml"];
  assert.deepEqual(handed, [twinless, twinless]);
});

test("a device adapter's pins print as a Pinned on line that survives a tiny token budget", async () => {
  // Arrange: a fake e2e adapter that reports what it pinned on ios.
  const pins = [{ platform: "ios" as Platform, pins: ["seed passed as -e TESTORCH_SEED", "browser not pinned: no browser on a device"] }];
  const adapter: RunnerAdapter = { name: "fake-e2e", layer: "e2e", detect: async () => true, run: async () => ({ results: [], pins }) };
  const line = "Pinned on ios: seed passed as -e TESTORCH_SEED · browser not pinned: no browser on a device";

  // Act: once with no budget and once with a budget far below the text length.
  const plain = await build(adapter).testChanges();
  const tiny = await build(adapter).testChanges({ tokenBudget: 1 });

  // Assert
  assert.deepEqual(plain.devicePins, pins);
  assert.ok(plain.text.split("\n").includes(line));
  assert.ok(tiny.text.split("\n").includes(line));
});

test("the default adapters include the Maestro adapter", () => {
  // Act
  const names = defaultAdapters().map((adapter) => adapter.name);

  // Assert
  assert.ok(names.includes("maestro"));
});
